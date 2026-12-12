// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { datadogRollupPlugin } from '@datadog/rollup-plugin';
import { datadogRspackPlugin } from '@datadog/rspack-plugin';
import { datadogVitePlugin } from '@datadog/vite-plugin';
import { datadogWebpackPlugin } from '@datadog/webpack-plugin';
import { mkdir, outputFile, readFile, readFileSync, rm } from '@dd/core/helpers/fs';
import type { BuildReport, BundlerName, Options } from '@dd/core/types';
import { getOutDir, getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { defaultPluginOptions } from '@dd/tests/_jest/helpers/mocks';
import { BUNDLERS, getBundlerConfig } from '@dd/tests/_jest/helpers/runBundlers';
import {
    buildWithRspack,
    buildWithVite,
    buildWithWebpack,
    configRollup,
    configRspack,
    configVite,
    configWebpack,
} from '@dd/tools/bundlers';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import { glob } from 'glob';
import nock from 'nock';
import path from 'path';
import type { RollupCache } from 'rollup';
import { rollup } from 'rollup';
import { gunzipSync } from 'zlib';

import { SYMBOL_TABLE_PATH_ENV } from './constants';
import { viteWorkerReadableIds } from './symbol-table/readable-ids';
import type { SymbolTablePayload, SymDbScope } from './symbol-table/serialize';
import { hashFunctionId } from './transform/functionId';

type XpackCompiler = { options: { module: { rules: object[] } } };

type TableFunction = {
    functionId: string;
    name: string;
    sourceFile: string;
    startLine: number | undefined;
    endLine: number | undefined;
    parentName: string | undefined;
};

// The repository root holds the git marker, the build root is its `app` directory.
const APP_DIR = 'app';
const VIRTUAL_PEER_PATH = '.yarn/__virtual__/peer-virtual-0123456789/1/packages/peer/index.js';
const XPACK_BUNDLERS: BundlerName[] = ['webpack', 'rspack'];
const PROBE_CALL_RX =
    /(?<![\w$.])globalThis\s*(?:(?:\?\.|\.)\s*\$dd\s*(?:\?\.|\.)|\.\s*\$dd\s*&&\s*(?:globalThis\s*\.\s*)?\$dd\s*\.)\s*([A-Za-z][A-Za-z0-9_]{11})(?![\w$])/g;
// The readable IDs of some of the fixture's functions, with paths relative to the repository root.
const EXPECTED_FUNCTIONS = [
    { readableId: 'app/src/math.js;add', sourceFile: 'app/src/math.js', name: 'add' },
    { readableId: 'app/src/math.js;add/double', sourceFile: 'app/src/math.js', name: 'double' },
    {
        readableId: 'app/src/main.js;<anonymous>',
        sourceFile: 'app/src/main.js',
        name: '<anonymous>',
    },
    {
        readableId: 'packages/lib/index.js;libGreet',
        sourceFile: 'packages/lib/index.js',
        name: 'libGreet',
    },
    {
        readableId: 'packages/peer/index.js;peerHello',
        sourceFile: 'packages/peer/index.js',
        name: 'peerHello',
    },
];

const PEER_SOURCE = `export function peerHello() {
    return 'hello from peer';
}
`;

const FIXTURE_FILES: Record<string, string> = {
    'app/src/main.js': `import { libGreet } from '@fixture/lib';
import { peerHello } from '../../${VIRTUAL_PEER_PATH}';
import { add, triple } from './math.js';

export const values = [1, 2].map(function (value) {
    return add(value, 1);
});

console.log(values, libGreet(), peerHello(), triple(2));
`,
    // webpack and rspack also cover a module ID with a query string.
    'app/src/main-xpack.js': `import { render } from './component.js?query';
import { values } from './main.js';

console.log(render(values.join(',')));
`,
    'app/src/math.js': `export function add(a, b) {
    const double = (value) => {
        return value * 2;
    };
    return double(a) + b;
}

export const triple = (value) =>
    value *
    3;
`,
    'app/src/component.js': `export function render(label) {
    return '<p>' + label + '</p>';
}
`,
    // Only the Vite worker build imports these.
    'app/src/worker-page.js': `export function startWorker() {
    return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
}

startWorker();
`,
    'app/src/worker.js': `export function onMessage(event) {
    return event.data * 2;
}

self.onmessage = onMessage;
`,
    'packages/lib/package.json': JSON.stringify({
        name: '@fixture/lib',
        version: '1.0.0',
        main: 'index.js',
    }),
    'packages/lib/index.js': `export function libGreet() {
    return 'hello from lib';
}
`,
    'packages/peer/index.js': PEER_SOURCE,
    // Yarn PnP loads packages with peer dependencies through virtual paths.
    [VIRTUAL_PEER_PATH]: PEER_SOURCE,
};

// Real webpack and rspack builds run a loader producing a source map before the Datadog plugins,
// which unplugin needs to chain their source maps.
const SOURCE_MAP_LOADER = path.resolve(
    __dirname,
    '../../../tests/src/_jest/fixtures/circular_project/identity-source-map-loader.cjs',
);
const sourceMapLoaderPlugin = {
    apply(compiler: XpackCompiler) {
        compiler.options.module.rules.unshift({ test: /\.js$/, loader: SOURCE_MAP_LOADER });
    },
};

// A webpack and Rspack loader that records each module it builds, as opposed to taking from a cache.
const MODULE_BUILD_RECORDER = `const fs = require('fs');
module.exports = function recordModuleBuild(source, map) {
    fs.appendFileSync(this.getOptions().logPath, this.resourcePath + '\\n');
    this.callback(null, source, map);
};
`;

const PLUGIN_OVERRIDES: Partial<Options> = {
    enableGit: false,
    liveDebugger: {},
    metadata: { version: '1.0.0' },
    sourcemaps: { debugId: true },
};

const createFixture = async (workingDir: string) => {
    const writes = Object.entries(FIXTURE_FILES).map(([file, content]) => {
        const filepath = path.resolve(workingDir, file);
        return outputFile(filepath, content);
    });
    await Promise.all(writes);

    // A workspace package linked into node_modules.
    const linkPath = path.resolve(workingDir, 'app/node_modules/@fixture/lib');
    const linkTarget = path.resolve(workingDir, 'packages/lib');
    const linkDir = path.dirname(linkPath);
    await mkdir(linkDir);
    await fsp.symlink(linkTarget, linkPath, 'dir');

    // The symbol table only needs the repository root, which the `.git` entry marks.
    const gitDir = path.resolve(workingDir, '.git');
    await mkdir(gitDir);
};

// Turn the fixture into a git repository with a remote, for the upload.
const REPOSITORY_URL = 'https://github.com/DataDog/symbol-table-fixture';
const initGitRepository = (workingDir: string) => {
    const commands = [
        ['init', '-q'],
        ['remote', 'add', 'origin', REPOSITORY_URL],
        ['add', '-A'],
        [
            '-c',
            'user.name=fixture',
            '-c',
            'user.email=fixture@example.com',
            'commit',
            '-q',
            '-m',
            'init',
        ],
    ];
    for (const args of commands) {
        execFileSync('git', args, { cwd: workingDir });
    }
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workingDir });
    // Git configuration can rewrite remote URLs (`insteadOf`), so read it back like the git plugin.
    const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: workingDir });
    return { commitSha: commitSha.toString().trim(), remoteUrl: remoteUrl.toString().trim() };
};

// Build with the symbol table dump enabled, and return the dump.
const buildWithSymbolTable = async (dumpPath: string, build: () => Promise<string[]>) => {
    process.env[SYMBOL_TABLE_PATH_ENV] = dumpPath;
    try {
        const errors = await build();
        expect(errors).toEqual([]);
    } finally {
        delete process.env[SYMBOL_TABLE_PATH_ENV];
    }

    const dump = await readFile(dumpPath);
    const table: SymbolTablePayload = JSON.parse(dump);
    return table;
};

const flattenScopes = (
    scopes: SymDbScope[] = [],
    parentName: string | undefined = undefined,
): TableFunction[] =>
    scopes.flatMap((scope) => {
        if (scope.scope_type === 'MODULE') {
            return flattenScopes(scope.scopes);
        }

        const tableFunction: TableFunction = {
            functionId: scope.language_specifics?.function_id ?? '',
            name: scope.name,
            sourceFile: scope.source_file,
            startLine: scope.start_line,
            endLine: scope.end_line,
            parentName,
        };
        const children = flattenScopes(scope.scopes, scope.name);
        return [tableFunction, ...children];
    });

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

// The functions of the table that an upload carries, gzipped in a part of its multipart body.
const getUploadedFunctions = (body: unknown, contentType: unknown): string[] => {
    const boundary = typeof contentType === 'string' ? /boundary=(.+)$/.exec(contentType)?.[1] : '';
    let bytes: Buffer | undefined;
    if (Buffer.isBuffer(body)) {
        bytes = body;
    } else if (typeof body === 'string') {
        bytes = Buffer.from(body, 'hex');
    }
    if (!bytes || !boundary) {
        return [];
    }

    const fileStart = bytes.indexOf(GZIP_MAGIC);
    const fileEnd = bytes.indexOf(`\r\n--${boundary}`, fileStart);
    const file = bytes.subarray(fileStart, fileEnd);
    const content = gunzipSync(file).toString('utf-8');
    const payload: SymbolTablePayload = JSON.parse(content);
    const functions = flattenScopes(payload.scopes);
    return functions.map(({ sourceFile, name }) => `${sourceFile}:${name}`);
};

const getOutputFunctionIds = async (outDir: string) => {
    const files = await glob('**/*.{js,mjs}', { cwd: outDir, absolute: true });
    const contents = files.map((file) => readFileSync(file));
    const functionIds = contents.flatMap((content) => {
        const matches = content.matchAll(PROBE_CALL_RX);
        return [...matches].map(([, functionId]) => functionId);
    });
    return [...new Set(functionIds)].sort();
};

// A build that can run twice, the second time from the first one's cache.
type CachedBuild = {
    // Build the fixture, and return the errors.
    build: () => Promise<string[]>;
    // The fixture files that the builds since the last call built, as opposed to taking from the
    // cache.
    takeModuleBuilds: () => Promise<string[]>;
};

const FIXTURE_FILE_PATHS = new Set(Object.keys(FIXTURE_FILES));

const getFixtureFiles = (workingDir: string, filepaths: string[]) => {
    const relativePaths = filepaths.map((filepath) => path.relative(workingDir, filepath));
    return relativePaths.filter((relativePath) => FIXTURE_FILE_PATHS.has(relativePath));
};

// Record the fixture files that webpack or Rspack builds, with a loader that runs for every module
// that doesn't come from the cache.
const setUpModuleBuildRecorder = async (workingDir: string, name: string) => {
    const loaderPath = path.resolve(workingDir, `${name}-build-recorder.cjs`);
    const logPath = path.resolve(workingDir, `${name}-builds.log`);
    await outputFile(loaderPath, MODULE_BUILD_RECORDER);
    await outputFile(logPath, '');

    const plugin = {
        apply(compiler: XpackCompiler) {
            compiler.options.module.rules.unshift({
                test: /\.js$/,
                loader: loaderPath,
                options: { logPath },
            });
        },
    };
    const takeModuleBuilds = async () => {
        const log = await readFile(logPath);
        await outputFile(logPath, '');
        const filepaths = log.split('\n').filter(Boolean);
        return getFixtureFiles(workingDir, filepaths);
    };

    return { plugin, takeModuleBuilds };
};

const setUpWebpackCache = async (workingDir: string, outDir: string): Promise<CachedBuild> => {
    const appDir = path.resolve(workingDir, APP_DIR);
    const cacheDirectory = path.resolve(workingDir, 'webpack-cache');
    const recorder = await setUpModuleBuildRecorder(workingDir, 'webpack');

    const build = async () => {
        const plugin = datadogWebpackPlugin({ ...defaultPluginOptions, ...PLUGIN_OVERRIDES });
        const config = configWebpack({
            workingDir: appDir,
            outDir,
            entry: { main: './src/main-xpack.js' },
            plugins: [sourceMapLoaderPlugin, recorder.plugin, plugin],
        });
        config.cache = { type: 'filesystem', cacheDirectory };
        const { errors } = await buildWithWebpack(config);
        return errors;
    };

    return { build, takeModuleBuilds: recorder.takeModuleBuilds };
};

const setUpRspackCache = async (workingDir: string, outDir: string): Promise<CachedBuild> => {
    const appDir = path.resolve(workingDir, APP_DIR);
    const cacheDirectory = path.resolve(workingDir, 'rspack-cache');
    const recorder = await setUpModuleBuildRecorder(workingDir, 'rspack');

    const build = async () => {
        const plugin = datadogRspackPlugin({ ...defaultPluginOptions, ...PLUGIN_OVERRIDES });
        const config = configRspack({
            workingDir: appDir,
            outDir,
            entry: { main: './src/main-xpack.js' },
            plugins: [sourceMapLoaderPlugin, recorder.plugin, plugin],
        });
        const { errors } = await buildWithRspack({
            ...config,
            cache: true,
            experiments: {
                ...config.experiments,
                cache: {
                    type: 'persistent',
                    storage: { type: 'filesystem', directory: cacheDirectory },
                },
            },
        });
        return errors;
    };

    return { build, takeModuleBuilds: recorder.takeModuleBuilds };
};

const setUpRollupCache = async (workingDir: string, outDir: string): Promise<CachedBuild> => {
    const appDir = path.resolve(workingDir, APP_DIR);
    let cache: RollupCache | undefined;
    let transformedIds: string[] = [];
    // Rollup runs no transform hook for the modules it takes from the cache.
    const recordTransforms = {
        name: 'record-transforms',
        transform(code: string, id: string) {
            transformedIds.push(id);
            return null;
        },
    };

    const build = async () => {
        const plugin = datadogRollupPlugin({ ...defaultPluginOptions, ...PLUGIN_OVERRIDES });
        const config = configRollup({
            workingDir: appDir,
            outDir,
            entry: { main: './src/main.js' },
            plugins: [recordTransforms, plugin],
        });
        const { output } = config;
        if (!output || Array.isArray(output)) {
            throw new Error('Expected a single Rollup output.');
        }

        const bundle = await rollup({ ...config, cache });
        cache = bundle.cache;
        await bundle.write(output);
        await bundle.close();
        return [];
    };
    const takeModuleBuilds = async () => {
        const fixtureFiles = getFixtureFiles(workingDir, transformedIds);
        transformedIds = [];
        return fixtureFiles;
    };

    return { build, takeModuleBuilds };
};

const CACHE_CASES: {
    description: string;
    bundlerName: BundlerName;
    setUp: (workingDir: string, outDir: string) => Promise<CachedBuild>;
}[] = [
    {
        description: 'webpack | warm filesystem cache',
        bundlerName: 'webpack',
        setUp: setUpWebpackCache,
    },
    {
        description: 'rspack | warm persistent cache',
        bundlerName: 'rspack',
        setUp: setUpRspackCache,
    },
    { description: 'rollup | warm cache', bundlerName: 'rollup', setUp: setUpRollupCache },
];

describe('Live Debugger symbol table', () => {
    const tables: Partial<Record<BundlerName, SymbolTablePayload>> = {};
    const outputFunctionIds: Partial<Record<BundlerName, string[]>> = {};
    const outputContents: Partial<Record<BundlerName, string[]>> = {};
    const buildLogs: Partial<Record<BundlerName, BuildReport['logs']>> = {};
    let workingDir: string;
    let appDir: string;

    beforeAll(async () => {
        const seed = `${Math.abs(jest.getSeed())}.symbol-table`;
        workingDir = getTempWorkingDir(seed);
        appDir = path.resolve(workingDir, APP_DIR);
        await createFixture(workingDir);
        const buildRoot = appDir;

        // Run the builds sequentially to ease the resources usage.
        for (const { name: bundlerName, run } of BUNDLERS) {
            const isXpack = XPACK_BUNDLERS.includes(bundlerName);
            const entry = { main: isXpack ? './src/main-xpack.js' : './src/main.js' };
            const plugins = isXpack ? [sourceMapLoaderPlugin] : [];
            const dumpPath = path.resolve(workingDir, `symbol-table.${bundlerName}.json`);
            const outDir = getOutDir(appDir, bundlerName);

            // eslint-disable-next-line no-await-in-loop
            tables[bundlerName] = await buildWithSymbolTable(dumpPath, async () => {
                const pluginOverrides: Partial<Options> = {
                    ...PLUGIN_OVERRIDES,
                    customPlugins: ({ context }) => {
                        buildLogs[bundlerName] = context.build.logs;
                        return [];
                    },
                };
                const config = getBundlerConfig(bundlerName, buildRoot, pluginOverrides, {
                    entry,
                    plugins,
                });
                const { errors } = await run(buildRoot, config);
                return errors;
            });
            // eslint-disable-next-line no-await-in-loop
            outputFunctionIds[bundlerName] = await getOutputFunctionIds(outDir);
            // eslint-disable-next-line no-await-in-loop
            const outputFiles = await glob('**/*', { cwd: outDir, absolute: true, nodir: true });
            outputContents[bundlerName] = outputFiles.map((file) => readFileSync(file));
        }
    }, 200000);

    afterAll(async () => {
        if (!process.env.NO_CLEANUP) {
            await rm(workingDir);
        }
    });

    describe.each(BUNDLERS)('$name | $version', ({ name: bundlerName }) => {
        const getTable = () => tables[bundlerName];
        const getFunctions = () => flattenScopes(getTable()?.scopes);
        const getFunction = (sourceFile: string, name: string) =>
            getFunctions().find(
                (tableFunction) =>
                    tableFunction.sourceFile === sourceFile && tableFunction.name === name,
            );

        test('Should report how many functions it instrumented.', () => {
            const logs = buildLogs[bundlerName] ?? [];
            const messages = logs.map((log) => log.message);

            expect(messages).toContainEqual(
                expect.stringMatching(
                    /^Live Debugger: [1-9]\d*\/\d+ functions instrumented across/,
                ),
            );
        });

        test('Should list exactly the function IDs present in the output.', () => {
            const functionIds = getFunctions().map((tableFunction) => tableFunction.functionId);
            const uniqueFunctionIds = [...new Set(functionIds)].sort();

            expect(outputFunctionIds[bundlerName]?.length).toBeGreaterThan(0);
            expect(uniqueFunctionIds).toEqual(outputFunctionIds[bundlerName]);
        });

        test('Should pass hashes of readable IDs relative to the repository root.', () => {
            const functionIds = outputFunctionIds[bundlerName] ?? [];
            const unhashedFunctionIds = functionIds.filter(
                (functionId) => !/^[A-Za-z][A-Za-z0-9_]{11}$/.test(functionId),
            );
            const expectedFunctionIds = EXPECTED_FUNCTIONS.map(({ readableId }) =>
                hashFunctionId(readableId),
            );

            expect(unhashedFunctionIds).toEqual([]);
            expect(functionIds).toEqual(expect.arrayContaining(expectedFunctionIds));
        });

        test('Should name each function from the readable ID its function ID is the hash of.', () => {
            const functions = getFunctions();
            const sourceFiles = functions.map((tableFunction) => tableFunction.sourceFile);
            const unexpectedSourceFiles = sourceFiles.filter(
                (sourceFile) =>
                    sourceFile.includes('__virtual__') ||
                    sourceFile.includes('?') ||
                    sourceFile.startsWith('../') ||
                    path.isAbsolute(sourceFile),
            );

            for (const { readableId, sourceFile, name } of EXPECTED_FUNCTIONS) {
                const functionId = hashFunctionId(readableId);
                expect(functions).toContainEqual(
                    expect.objectContaining({ functionId, sourceFile, name }),
                );
            }
            expect(unexpectedSourceFiles).toEqual([]);
        });

        test('Should give each function ID a single location.', () => {
            const functionIds = getFunctions().map((tableFunction) => tableFunction.functionId);
            const uniqueFunctionIds = new Set(functionIds);

            expect(functionIds.length).toBeGreaterThan(0);
            expect(uniqueFunctionIds.size).toBe(functionIds.length);
        });

        test('Should describe the build.', () => {
            const table = getTable();
            expect(table?.language).toBe('browser');
            expect(table?.version).toBe('1.0.0');
            expect(table?.chunk_debug_ids?.length).toBeGreaterThan(0);

            for (const moduleScope of table?.scopes ?? []) {
                expect(moduleScope.scope_type).toBe('MODULE');
                expect(moduleScope.start_line).toBeUndefined();
                expect(moduleScope.language_specifics?.chunk_debug_ids?.length).toBeGreaterThan(0);
            }
        });

        test('Should give paths relative to the repository root, with original line ranges.', () => {
            expect(getFunction('app/src/math.js', 'add')).toMatchObject({
                startLine: 1,
                endLine: 6,
                parentName: undefined,
            });
            expect(getFunction('app/src/math.js', 'double')).toMatchObject({
                startLine: 2,
                endLine: 4,
                parentName: 'add',
            });
            expect(getFunction('app/src/main.js', '<anonymous>')).toMatchObject({
                startLine: 5,
                endLine: 7,
            });
        });

        test('Should give arrow functions with an expression body their line range.', () => {
            expect(getFunction('app/src/math.js', 'triple')).toMatchObject({
                startLine: 9,
                endLine: 10,
            });
        });

        test('Should resolve symlinked workspace packages to their repository path.', () => {
            expect(getFunction('packages/lib/index.js', 'libGreet')).toMatchObject({
                startLine: 1,
                endLine: 3,
            });
        });

        test('Should resolve Yarn PnP virtual paths to their repository path.', () => {
            expect(getFunction('packages/peer/index.js', 'peerHello')).toMatchObject({
                startLine: 1,
                endLine: 3,
            });

            const sourceFiles = getFunctions().map((tableFunction) => tableFunction.sourceFile);
            const virtualSourceFiles = sourceFiles.filter((sourceFile) =>
                sourceFile.includes('__virtual__'),
            );
            expect(virtualSourceFiles).toEqual([]);
        });

        test('Should not write the symbol table to the output directory.', () => {
            const contents = outputContents[bundlerName] ?? [];
            expect(contents.length).toBeGreaterThan(0);

            const tableContents = contents.filter((content) => content.includes('"scope_type"'));
            expect(tableContents).toEqual([]);
        });

        if (XPACK_BUNDLERS.includes(bundlerName)) {
            test('Should strip the query string of module IDs.', () => {
                expect(getFunction('app/src/component.js', 'render')).toMatchObject({
                    startLine: 1,
                    endLine: 3,
                });
            });
        }
    });

    // A second build that takes every module from the cache still names their functions, from the
    // readable IDs that the bundler cached with each module.
    describe.each(CACHE_CASES)('$description', ({ bundlerName, setUp }) => {
        if (!BUNDLERS.some(({ name }) => name === bundlerName)) {
            test.skip(`${bundlerName} is not part of this run.`, () => {});
            return;
        }

        let coldTable: SymbolTablePayload | undefined;
        let warmTable: SymbolTablePayload | undefined;
        let coldModuleBuilds: string[] = [];
        let warmModuleBuilds: string[] = [];
        let warmOutputFunctionIds: string[] = [];

        beforeAll(async () => {
            const variant = `${bundlerName}-cache`;
            const outDir = getOutDir(appDir, variant);
            const cachedBuild = await setUp(workingDir, outDir);

            const coldDumpPath = path.resolve(workingDir, `symbol-table.${variant}-cold.json`);
            coldTable = await buildWithSymbolTable(coldDumpPath, cachedBuild.build);
            coldModuleBuilds = await cachedBuild.takeModuleBuilds();
            const warmDumpPath = path.resolve(workingDir, `symbol-table.${variant}-warm.json`);
            warmTable = await buildWithSymbolTable(warmDumpPath, cachedBuild.build);
            warmModuleBuilds = await cachedBuild.takeModuleBuilds();
            warmOutputFunctionIds = await getOutputFunctionIds(outDir);
        }, 200000);

        test('Should take every module from the cache in the second build.', () => {
            expect(coldModuleBuilds.length).toBeGreaterThan(0);
            expect(warmModuleBuilds).toEqual([]);
        });

        test('Should name the functions of modules that come from the cache.', () => {
            const warmFunctions = flattenScopes(warmTable?.scopes);
            const warmFunctionIds = warmFunctions.map((tableFunction) => tableFunction.functionId);
            const uniqueWarmFunctionIds = [...new Set(warmFunctionIds)].sort();

            expect(warmOutputFunctionIds.length).toBeGreaterThan(0);
            expect(uniqueWarmFunctionIds).toEqual(warmOutputFunctionIds);
            expect(warmFunctions).toContainEqual(
                expect.objectContaining({
                    functionId: hashFunctionId('app/src/math.js;add'),
                    sourceFile: 'app/src/math.js',
                    name: 'add',
                    startLine: 1,
                    endLine: 6,
                }),
            );
            // Not the whole table: Rspack's persistent cache changes the chunks' content hashes,
            // and so their debug IDs, even when their code is the same.
            const coldFunctions = flattenScopes(coldTable?.scopes);
            expect(warmFunctions).toEqual(coldFunctions);
        });
    });
    // Vite builds each worker with its own plugin instance, and adds the worker's code to the output
    // of the build that imports it.
    describe.each([
        { description: 'the options of the page', variant: 'vite-worker' },
        { description: 'a plugin that only instruments', variant: 'vite-worker-instrument' },
        // Vite's docs ask for new instances, but some configs reuse the page's.
        { description: "the page's plugin instance", variant: 'vite-worker-shared' },
    ])('vite | worker with $description', ({ variant }) => {
        if (!BUNDLERS.some(({ name }) => name === 'vite')) {
            test.skip('vite is not part of this run.', () => {});
            return;
        }

        let workerTable: SymbolTablePayload | undefined;

        beforeAll(async () => {
            const outDir = getOutDir(appDir, variant);
            const dumpPath = path.resolve(workingDir, `symbol-table.${variant}.json`);
            const getPlugin = () =>
                datadogVitePlugin({ ...defaultPluginOptions, ...PLUGIN_OVERRIDES });
            // Created before the dump is turned on, and without what the upload needs, so it
            // doesn't need the symbols itself.
            const instrumentingPlugin = datadogVitePlugin({
                ...defaultPluginOptions,
                enableGit: false,
                liveDebugger: {},
            });
            // The other cases' worker builds fill the same map.
            viteWorkerReadableIds.clear();

            workerTable = await buildWithSymbolTable(dumpPath, async () => {
                const pagePlugin = getPlugin();
                const getWorkerPlugin = () => {
                    if (variant === 'vite-worker-instrument') {
                        return instrumentingPlugin;
                    }
                    return variant === 'vite-worker-shared' ? pagePlugin : getPlugin();
                };
                const config = configVite({
                    workingDir: appDir,
                    outDir,
                    entry: { main: './src/worker-page.js' },
                    plugins: [pagePlugin],
                });
                const { errors } = await buildWithVite({
                    ...config,
                    worker: { format: 'es', plugins: () => [getWorkerPlugin()] },
                });
                return errors;
            });
        }, 200000);

        test('Should name the functions of the worker.', () => {
            const functions = flattenScopes(workerTable?.scopes);
            const workerFunctionId = hashFunctionId('app/src/worker.js;onMessage');

            expect(functions).toContainEqual(
                expect.objectContaining({
                    functionId: workerFunctionId,
                    sourceFile: 'app/src/worker.js',
                    name: 'onMessage',
                }),
            );
            expect(functions).toContainEqual(
                expect.objectContaining({
                    sourceFile: 'app/src/worker-page.js',
                    name: 'startWorker',
                }),
            );
        });
    });
    // Minifiers rewrite the injected code and don't map every token, like web-ui's production builds.
    // With Exception Replay, `$dc.<id>` instead of `.$ddt` marks the end of each function.
    describe.each([{ exceptionReplay: false }, { exceptionReplay: true }])(
        'rspack | minified production build, exceptionReplay: $exceptionReplay',
        ({ exceptionReplay }) => {
            if (!BUNDLERS.some(({ name }) => name === 'rspack')) {
                test.skip('rspack is not part of this run.', () => {});
                return;
            }

            let minifiedTable: SymbolTablePayload | undefined;

            beforeAll(async () => {
                const variant = exceptionReplay ? 'rspack-production-er' : 'rspack-production';
                const outDir = getOutDir(appDir, variant);
                const dumpPath = path.resolve(workingDir, `symbol-table.${variant}.json`);

                minifiedTable = await buildWithSymbolTable(dumpPath, async () => {
                    const plugin = datadogRspackPlugin({
                        ...defaultPluginOptions,
                        ...PLUGIN_OVERRIDES,
                        liveDebugger: { exceptionReplay },
                        rum: { privacy: {} },
                    });
                    const config = configRspack({
                        workingDir: appDir,
                        outDir,
                        entry: { main: './src/main-xpack.js' },
                        plugins: [sourceMapLoaderPlugin, plugin],
                    });
                    const { errors } = await buildWithRspack({
                        ...config,
                        mode: 'production',
                        optimization: { ...config.optimization, minimize: true },
                    });
                    return errors;
                });
            }, 200000);

            test('Should give every function its original line range.', () => {
                const functions = flattenScopes(minifiedTable?.scopes);
                const withoutLines = functions.filter((tableFunction) => !tableFunction.endLine);

                expect(functions.length).toBeGreaterThan(0);
                expect(withoutLines).toEqual([]);
                expect(functions).toContainEqual(
                    expect.objectContaining({
                        sourceFile: 'app/src/math.js',
                        name: 'add',
                        startLine: 1,
                        endLine: 6,
                    }),
                );
                expect(functions).toContainEqual(
                    expect.objectContaining({
                        sourceFile: 'app/src/math.js',
                        name: 'double',
                        startLine: 2,
                        endLine: 4,
                        parentName: 'add',
                    }),
                );

                // The end of an expression body is the last token the minifier keeps mapped.
                const triple = functions.find((tableFunction) => tableFunction.name === 'triple');
                expect(triple?.startLine).toBe(9);
                expect(triple?.endLine).toBeGreaterThanOrEqual(9);
                expect(triple?.endLine).toBeLessThanOrEqual(10);
            });
        },
    );
    describe('upload', () => {
        type UploadRequest = {
            path: string;
            apiKey: string | string[] | undefined;
            functions: string[];
        };
        type ViteWorkerPlugin = 'separate' | 'shared';
        const VITE_WORKER_PLUGINS: ViteWorkerPlugin[] = ['separate', 'shared'];
        const uploads: Partial<Record<BundlerName, UploadRequest[]>> = {};
        const viteWorkerUploads: Partial<Record<ViteWorkerPlugin, UploadRequest[]>> = {};
        const buildErrors: string[] = [];
        let uploadDir: string;
        let repository: { commitSha: string; remoteUrl: string };

        beforeAll(async () => {
            const seed = `${Math.abs(jest.getSeed())}.symbol-table-upload`;
            uploadDir = getTempWorkingDir(seed);
            await createFixture(uploadDir);
            repository = initGitRepository(uploadDir);
            const buildRoot = path.resolve(uploadDir, APP_DIR);

            let requests: UploadRequest[] = [];
            nock('https://debugger-intake.datadoghq.com')
                .persist()
                .post('/api/v2/debugger')
                .query(true)
                .reply(function recordUpload(uri, body) {
                    const contentType = this.req.headers['content-type'];
                    const functions = getUploadedFunctions(body, contentType);
                    requests.push({
                        path: this.req.path,
                        apiKey: this.req.headers['dd-api-key'],
                        functions,
                    });
                    return [202, '{}'];
                });

            const uploadOverrides: Partial<Options> = {
                ...PLUGIN_OVERRIDES,
                enableGit: true,
                metadata: { version: '1.0.0', service: 'fixture-service' },
            };

            // Run the builds sequentially to ease the resources usage.
            for (const { name: bundlerName, run } of BUNDLERS) {
                const isXpack = XPACK_BUNDLERS.includes(bundlerName);
                const entry = { main: isXpack ? './src/main-xpack.js' : './src/main.js' };
                const plugins = isXpack ? [sourceMapLoaderPlugin] : [];
                const config = getBundlerConfig(bundlerName, buildRoot, uploadOverrides, {
                    entry,
                    plugins,
                });
                // eslint-disable-next-line no-await-in-loop
                const { errors } = await run(buildRoot, config);
                buildErrors.push(...errors);
                uploads[bundlerName] = requests;
                requests = [];
            }

            // A worker's own plugin with the page's options, or the page's plugin instance, doesn't
            // upload the worker's symbols itself.
            const runsVite = BUNDLERS.some(({ name }) => name === 'vite');
            for (const workerPlugin of runsVite ? VITE_WORKER_PLUGINS : []) {
                const getPlugin = () =>
                    datadogVitePlugin({ ...defaultPluginOptions, ...uploadOverrides });
                const pagePlugin = getPlugin();
                const config = configVite({
                    workingDir: buildRoot,
                    outDir: getOutDir(buildRoot, `vite-worker-${workerPlugin}`),
                    entry: { main: './src/worker-page.js' },
                    plugins: [pagePlugin],
                });
                const getWorkerPlugin = () =>
                    workerPlugin === 'shared' ? pagePlugin : getPlugin();
                // Other builds' workers fill the same map.
                viteWorkerReadableIds.clear();
                // eslint-disable-next-line no-await-in-loop
                const { errors } = await buildWithVite({
                    ...config,
                    worker: { format: 'es', plugins: () => [getWorkerPlugin()] },
                });
                buildErrors.push(...errors);
                viteWorkerUploads[workerPlugin] = requests;
                requests = [];
            }
        }, 200000);

        afterAll(async () => {
            nock.cleanAll();
            if (!process.env.NO_CLEANUP) {
                await rm(uploadDir);
            }
        });

        test('Should build without errors.', () => {
            expect(buildErrors).toEqual([]);
        });

        test.each(VITE_WORKER_PLUGINS)(
            'Should upload the table once for a Vite build with a %s worker plugin.',
            (workerPlugin) => {
                if (!BUNDLERS.some(({ name }) => name === 'vite')) {
                    return;
                }

                const requests = viteWorkerUploads[workerPlugin] ?? [];
                const functions = requests.flatMap((request) => request.functions);

                expect(requests).toHaveLength(1);
                expect(functions).toEqual(
                    expect.arrayContaining([
                        'app/src/worker-page.js:startWorker',
                        'app/src/worker.js:onMessage',
                    ]),
                );
            },
        );

        test.each(BUNDLERS)('Should upload the table once with $name.', ({ name: bundlerName }) => {
            const requests = uploads[bundlerName] ?? [];
            const [request] = requests;

            expect(requests).toHaveLength(1);
            expect(request.apiKey).toBe(defaultPluginOptions.auth.apiKey);

            const url = new URL(request.path, 'https://debugger-intake.datadoghq.com');
            expect(url.searchParams.get('ddtags')).toBe(
                `git.repository_url:${repository.remoteUrl},git.commit.sha:${repository.commitSha}`,
            );
        });
    });
});

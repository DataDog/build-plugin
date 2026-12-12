// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { mkdir, outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import type { BundlerName, Logger, Output } from '@dd/core/types';
import { getLoggerFactory } from '@dd/factory/helpers/logger';
import { PLUGIN_NAME } from '@dd/live-debugger-plugin/constants';
import {
    generateSymbolTable,
    getSymbolTablePlugin,
    writeSymbolTable,
} from '@dd/live-debugger-plugin/symbol-table/index';
import type { SymbolTablePayload } from '@dd/live-debugger-plugin/symbol-table/serialize';
import { serializeSymbolTable } from '@dd/live-debugger-plugin/symbol-table/serialize';
import type { SymbolTableEntry } from '@dd/live-debugger-plugin/symbol-table/types';
import { hashFunctionId } from '@dd/live-debugger-plugin/transform/functionId';
import { transformCode } from '@dd/live-debugger-plugin/transform/index';
import { validateOptions } from '@dd/live-debugger-plugin/validate';
import {
    getContextMock,
    getMockBuildReport,
    getMockData,
    getMockStores,
} from '@dd/tests/_jest/helpers/mocks';
import { transform } from 'esbuild';
import os from 'os';
import path from 'path';
import { stripVTControlCharacters } from 'util';

import type { CommandResult } from '../types';

import type { LiveDebuggerExpectations } from './live-debugger';
import {
    assertLiveDebuggerArtifacts,
    assertLiveDebuggerBuildOutput,
    assertSymbolsIncludeFileExtension,
} from './live-debugger';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-live-debugger-${process.pid}`);
const SUMMARY = 'Live Debugger: 25/30 functions instrumented across 5/6 files';
const SYMBOLS_WRITTEN = 'Live Debugger symbols: wrote 5 file(s) to "/tmp/symbols.json".';
// What an instrumented canary build reports besides warnings.
const INSTRUMENTED_OUTPUT = `${SUMMARY}\n${SYMBOLS_WRITTEN}`;

const WITH_SOURCE_MAPS: LiveDebuggerExpectations = { exceptionReplay: false, sourceMaps: true };
const WITHOUT_SOURCE_MAPS: LiveDebuggerExpectations = {
    exceptionReplay: false,
    sourceMaps: false,
};

// Symbols as Live Debugger writes them, with a function in each source file.
const getSymbols = (sourceFiles: string[]): SymbolTablePayload => {
    const entries = sourceFiles.map((sourceFile, index): SymbolTableEntry => {
        return {
            key: `${sourceFile};${index}`,
            functionId: `functionId${index}`,
            name: 'total',
            sourceFile,
            start: { line: 1, column: 0 },
            end: { line: 3, column: 0 },
            parentKey: undefined,
        };
    });
    const table = { entries, chunkDebugIds: undefined, fileChunkDebugIds: undefined };
    return serializeSymbolTable(table, undefined);
};

const resultWithOutput = (output: string): CommandResult => {
    return {
        durationMs: 1,
        exitCode: 0,
        output,
        signal: null,
    };
};

// What the build prints while `run` logs through Live Debugger's real logger.
// web-ui names its builds, which the logger prints too.
const captureBuildOutput = async (
    bundlerName: BundlerName,
    buildName: string | undefined,
    run: (log: Logger) => Promise<void>,
): Promise<string> => {
    const lines: string[] = [];
    const capture = (line: string) => {
        lines.push(line);
    };
    const consoleSpies = [
        jest.spyOn(console, 'log').mockImplementation(capture),
        jest.spyOn(console, 'warn').mockImplementation(capture),
        jest.spyOn(console, 'error').mockImplementation(capture),
    ];
    const data = getMockData({
        bundler: { name: bundlerName, version: '1.0.0' },
        metadata: { name: buildName },
    });
    const stores = getMockStores();
    const getLogger = getLoggerFactory(data, stores, 'info');
    try {
        const log = getLogger(PLUGIN_NAME);
        await run(log);
    } finally {
        for (const spy of consoleSpies) {
            spy.mockRestore();
        }
    }
    return lines.join('\n');
};

// A git repository with a chunk with an instrumented function, without a source
// map or a debug ID.
const writeChunk = async (functionId: string): Promise<Output> => {
    const gitDirectory = path.resolve(TEST_ROOT, '.git');
    await mkdir(gitDirectory);
    const code = `function f(){let p=$dd_probes('${functionId}');try{}catch(e){$dd_throw(p,e)}}`;
    const filepath = path.resolve(TEST_ROOT, 'dist/main.js');
    await outputFile(filepath, code);
    return { filepath, name: 'main.js', size: code.length, type: 'js', inputs: [] };
};

// What Live Debugger itself logs about the symbols of a canary build: the upload
// it skips without an API key, the chunks without a debug ID, and the symbols it
// writes. The chunk has no source map either.
const getCanaryBuildSymbolsOutput = (
    bundlerName: BundlerName,
    buildName: string | undefined,
): Promise<string> => {
    return captureBuildOutput(bundlerName, buildName, async (log) => {
        const readableId = 'src/main.js;f';
        const functionId = hashFunctionId(readableId);
        const chunk = await writeChunk(functionId);
        const table = await generateSymbolTable({
            outputs: [chunk],
            buildRoot: TEST_ROOT,
            readableIds: new Map([[functionId, readableId]]),
            log,
        });
        if (!table) {
            throw new Error('Live Debugger generated no symbols.');
        }
        const payload = serializeSymbolTable(table, undefined);
        const symbolsPath = path.resolve(TEST_ROOT, 'symbols.json');
        const outDir = path.dirname(chunk.filepath);
        await writeSymbolTable(payload, symbolsPath, outDir, log);

        const options = validateOptions({ liveDebugger: { enable: true } }, log);
        const context = getContextMock({ auth: { site: 'datadoghq.com' } });
        const symbolTable = getSymbolTablePlugin(options, context, log, () => true);
        const report = getMockBuildReport();
        await symbolTable.hooks.buildReport?.(report);
    });
};

// A warning about symbols that leave out functions, from Live Debugger itself.
const getLeftOutFunctionWarning = (): Promise<string> => {
    return captureBuildOutput('vite', undefined, async (log) => {
        const chunk = await writeChunk('unnamed00001');
        await generateSymbolTable({
            outputs: [chunk],
            buildRoot: TEST_ROOT,
            readableIds: new Map(),
            log,
        });
    });
};

// A function as Live Debugger instruments it, minified or not.
const getInstrumentedCode = async (exceptionReplay: boolean, minify: boolean): Promise<string> => {
    const result = transformCode({
        code: 'export function total(price, count) { return price * count; }',
        filePath: '/repository/src/total.js',
        repositoryRoot: '/repository',
        honorSkipComments: false,
        functionTypes: undefined,
        namedOnly: false,
        decorators: 'legacy',
        exceptionReplay,
        hasUndefinedTopLevelThis: true,
    });
    if (!minify) {
        return result.code;
    }
    const minified = await transform(result.code, { format: 'esm', minify: true });
    return minified.code;
};

describe('Live Debugger canary assertions', () => {
    beforeEach(async () => {
        await rm(TEST_ROOT);
    });

    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should require positive instrumentation only from the instrumented build', () => {
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('build complete'),
                'control',
                WITH_SOURCE_MAPS,
            );
        }).not.toThrow();
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput(INSTRUMENTED_OUTPUT),
                'all-functions',
                WITH_SOURCE_MAPS,
            );
        }).not.toThrow();
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Live Debugger: 0/30 functions instrumented across 0/6 files'),
                'all-functions',
                WITH_SOURCE_MAPS,
            );
        }).toThrow('did not report any Live Debugger instrumentation');
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Live Debugger: 1/1 functions instrumented across 1/1 files'),
                'control',
                WITH_SOURCE_MAPS,
            );
        }).toThrow('Control build unexpectedly ran Live Debugger');
    });

    test('should fail when instrumentation reports a recoverable transform error', () => {
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Instrumentation Error in /consumer/app.ts: parse failed'),
                'all-functions',
                WITH_SOURCE_MAPS,
            );
        }).toThrow('reported a Live Debugger error');
    });

    test('should accept the warnings of a canary build without source maps, like web-ui', async () => {
        const symbolsOutput = await getCanaryBuildSymbolsOutput('rspack', 'main build');
        const result = resultWithOutput(`${symbolsOutput}\n${SUMMARY}`);

        // The logger can color its prefixes.
        const plainOutput = stripVTControlCharacters(symbolsOutput);
        expect(plainOutput).toContain('[main build|warn|rspack|live-debugger] Not uploading');
        expect(plainOutput).toContain('have no debug ID');
        expect(plainOutput).toContain('have no source map');
        expect(plainOutput).toContain(
            '[main build|info|rspack|live-debugger] Live Debugger symbols: wrote 1 file(s)',
        );
        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'named-only', WITHOUT_SOURCE_MAPS);
        }).not.toThrow();
    });

    test('should reject chunks without a source map from a build that emits source maps', async () => {
        const symbolsOutput = await getCanaryBuildSymbolsOutput('vite', undefined);
        const result = resultWithOutput(`${symbolsOutput}\n${SUMMARY}`);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'named-only', WITH_SOURCE_MAPS);
        }).toThrow(
            "named-only build logged Live Debugger warnings that the canary doesn't expect: Live Debugger symbols: 1 chunk(s) have no source map",
        );
    });

    test('should reject symbols that leave out functions', async () => {
        const warnings = await getLeftOutFunctionWarning();
        const result = resultWithOutput(`${warnings}\n${INSTRUMENTED_OUTPUT}`);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'all-functions', WITHOUT_SOURCE_MAPS);
        }).toThrow(
            "all-functions build logged Live Debugger warnings that the canary doesn't expect: Live Debugger symbols: left out 1 function(s) whose name the build didn't keep",
        );
    });

    const unexpectedWarningCases = [
        {
            description: 'find a warning printed with the build name',
            line: '[main build|warn|rspack|live-debugger] Could not collect Live Debugger symbols: Error: ENOENT',
        },
        {
            description: 'find a warning behind the prefix of a script runner',
            line: '[warn] [warn|vite|live-debugger] Could not write Live Debugger symbols: Error: EACCES',
        },
        {
            description: 'find a colored warning',
            line: '\u001b[33m[warn|vite|live-debugger]\u001b[39m Live Debugger worker failed to start; falling back to inline transforms: timeout',
        },
    ];

    test.each(unexpectedWarningCases)('should $description', ({ line }) => {
        const result = resultWithOutput(`${line}\n${INSTRUMENTED_OUTPUT}`);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'named-only', WITH_SOURCE_MAPS);
        }).toThrow("Live Debugger warnings that the canary doesn't expect");
    });

    const ignoredLineCases = [
        {
            description: 'ignore what Live Debugger logs at other levels',
            line: '[info|vite|live-debugger] Live Debugger symbols: wrote 12 file(s) to "/tmp/symbols.json".',
        },
        {
            description: 'ignore the warnings of other plugins',
            line: '[warn|vite|error-tracking] Could not upload source maps.',
        },
    ];

    test.each(ignoredLineCases)('should $description', ({ line }) => {
        const result = resultWithOutput(`${line}\n${INSTRUMENTED_OUTPUT}`);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'named-only', WITH_SOURCE_MAPS);
        }).not.toThrow();
    });

    const writeArtifacts = async (exceptionReplay: boolean, minify: boolean): Promise<string[]> => {
        const plainPath = path.resolve(TEST_ROOT, 'plain.js');
        const instrumentedPath = path.resolve(TEST_ROOT, 'instrumented.js');
        const instrumented = await getInstrumentedCode(exceptionReplay, minify);
        await outputFile(plainPath, 'function plain() {}');
        await outputFile(instrumentedPath, instrumented);
        return [plainPath, instrumentedPath];
    };

    describe.each([false, true])('with minify: %s', (minify) => {
        test.each([false, true])(
            'should accept the exception hooks of a build with exceptionReplay: %s',
            async (exceptionReplay) => {
                const filePaths = await writeArtifacts(exceptionReplay, minify);

                const assertion = assertLiveDebuggerArtifacts(filePaths, 'named-only', {
                    exceptionReplay,
                    sourceMaps: true,
                });

                await expect(assertion).resolves.toBeUndefined();
            },
        );

        const mismatchedHookCases = [
            {
                description: 'reject throw hooks from a build that should use Exception Replay',
                exceptionReplay: false,
                error: "calls $dd_throw, which builds with exceptionReplay: true don't",
            },
            {
                description: "reject Exception Replay hooks from a build that shouldn't use it",
                exceptionReplay: true,
                error: "calls $dd_catch, which builds with exceptionReplay: false don't",
            },
        ];

        test.each(mismatchedHookCases)(
            'should $description',
            async ({ exceptionReplay, error }) => {
                const filePaths = await writeArtifacts(exceptionReplay, minify);

                const assertion = assertLiveDebuggerArtifacts(filePaths, 'named-only', {
                    exceptionReplay: !exceptionReplay,
                    sourceMaps: true,
                });

                await expect(assertion).rejects.toThrow(error);
            },
        );
    });

    test("should ignore a declaration of the hook a build doesn't call", async () => {
        const filePaths = await writeArtifacts(true, false);
        const declarationPath = path.resolve(TEST_ROOT, 'declaration.js');
        await outputFile(declarationPath, 'function $dd_throw(probes, error) {}');
        filePaths.push(declarationPath);

        const assertion = assertLiveDebuggerArtifacts(filePaths, 'named-only', {
            exceptionReplay: true,
            sourceMaps: true,
        });

        await expect(assertion).resolves.toBeUndefined();
    });

    test('should require the Live Debugger runtime marker and hooks from instrumented builds', async () => {
        const plainPath = path.resolve(TEST_ROOT, 'plain.js');
        const hooklessPath = path.resolve(TEST_ROOT, 'hookless.js');
        await outputFile(plainPath, 'function plain() {}');
        await outputFile(
            hooklessPath,
            "function f() { globalThis.$dd_probes && $dd_probes('a'); }",
        );

        const plain = assertLiveDebuggerArtifacts([plainPath], 'named-only', WITH_SOURCE_MAPS);
        const hookless = assertLiveDebuggerArtifacts(
            [hooklessPath],
            'named-only',
            WITH_SOURCE_MAPS,
        );
        const control = assertLiveDebuggerArtifacts([plainPath], 'control', WITH_SOURCE_MAPS);

        await expect(plain).rejects.toThrow('does not contain the Live Debugger runtime marker');
        await expect(hookless).rejects.toThrow('never calls $dd_throw');
        await expect(control).resolves.toBeUndefined();
    });

    test('should accept a multi-compiler build where a compilation wrote symbols for a file', () => {
        const output = [
            SUMMARY,
            'Live Debugger symbols: wrote 0 file(s) to "/tmp/symbols.json".',
            SYMBOLS_WRITTEN,
        ].join('\n');
        const result = resultWithOutput(output);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'all-functions', WITH_SOURCE_MAPS);
        }).not.toThrow();
    });

    const unwrittenSymbolsCases = [
        {
            description: "reject an instrumented build that doesn't report writing symbols",
            output: SUMMARY,
        },
        {
            description: 'reject an instrumented build that wrote symbols without a file',
            output: `${SUMMARY}\nLive Debugger symbols: wrote 0 file(s) to "/tmp/symbols.json".`,
        },
    ];

    test.each(unwrittenSymbolsCases)('should $description', ({ output }) => {
        const result = resultWithOutput(output);

        expect(() => {
            assertLiveDebuggerBuildOutput(result, 'named-only', WITH_SOURCE_MAPS);
        }).toThrow('did not report writing Live Debugger symbols for any file');
    });

    const writeSymbolsFile = async (
        symbols: SymbolTablePayload | { scopes: string } | undefined,
    ): Promise<string> => {
        const symbolsPath = path.resolve(TEST_ROOT, 'symbols.json');
        if (symbols) {
            await outputJson(symbolsPath, symbols);
        }
        return symbolsPath;
    };

    const acceptedExtensionCases = [
        {
            description: 'accept symbols with a function from a .vue file',
            sourceFiles: ['src/format.js', 'src/Cart.vue'],
        },
        {
            description: 'match the extension case-insensitively, as Live Debugger does',
            sourceFiles: ['src/Cart.VUE'],
        },
    ];

    test.each(acceptedExtensionCases)('should $description', async ({ sourceFiles }) => {
        const symbols = getSymbols(sourceFiles);
        const symbolsPath = await writeSymbolsFile(symbols);

        const assertion = assertSymbolsIncludeFileExtension(symbolsPath, '.vue');

        await expect(assertion).resolves.toBeUndefined();
    });

    const rejectedExtensionCases: {
        description: string;
        symbols: SymbolTablePayload | { scopes: string } | undefined;
        error: string;
    }[] = [
        {
            description: 'reject symbols without a function from a .vue file',
            symbols: getSymbols(['src/format.js', 'src/Cart.vue.js']),
            error: 'contain no function from a .vue file',
        },
        {
            description: 'reject an instrumented build that wrote no symbols',
            symbols: undefined,
            error: 'did not write Live Debugger symbols',
        },
        {
            description: 'reject symbols in an unknown format',
            symbols: { scopes: 'src/Cart.vue' },
            error: 'does not contain a list of scopes',
        },
    ];

    test.each(rejectedExtensionCases)('should $description', async ({ symbols, error }) => {
        const symbolsPath = await writeSymbolsFile(symbols);

        const assertion = assertSymbolsIncludeFileExtension(symbolsPath, '.vue');

        await expect(assertion).rejects.toThrow(error);
    });
});

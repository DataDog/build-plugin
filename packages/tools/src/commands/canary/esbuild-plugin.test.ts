// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, readFile, rm } from '@dd/core/helpers/fs';
import { execute } from '@dd/tools/helpers';
import os from 'os';
import { outdent } from 'outdent';
import path from 'path';

import { getCanaryEsbuildModule, importCanaryEsbuildModule } from './esbuild-plugin';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-esbuild-${process.pid}`);
const OUTPUT_ROOT = path.resolve(TEST_ROOT, 'build/canary/all-functions');
const PLUGIN_CALLS = path.resolve(TEST_ROOT, 'plugin-calls.jsonl');

// Stands in for @datadog/esbuild-plugin, and records the options of each build
// it's added to.
const FAKE_PLUGIN = outdent`
    import { appendFileSync } from 'fs';

    export const datadogEsbuildPlugin = (options) => ({
        name: 'fake-datadog-plugin',
        setup(build) {
            const call = { options, outfile: build.initialOptions.outfile, outdir: build.initialOptions.outdir };
            appendFileSync(${JSON.stringify(PLUGIN_CALLS)}, JSON.stringify(call) + '\\n');
        },
    });
`;

// A build script like xterm.js's: it imports esbuild's API and builds into
// paths relative to the working directory, here also from a package's own.
const BUILD_SCRIPT = outdent`
    import { build, context, default as esbuild } from 'esbuild';
    import path from 'path';

    await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', outfile: 'lib/index.mjs' });
    await esbuild.build({ entryPoints: ['src/index.ts'], format: 'cjs', outdir: 'out/' });
    const packageDirectory = path.resolve('addons/fit');
    const watcher = await context({ absWorkingDir: packageDirectory, entryPoints: ['src/index.ts'], outdir: 'out' });
    await watcher.rebuild();
    await watcher.dispose();
`;

// What the canary passes to each build, which the build script doesn't see.
const RUN_SCRIPT = outdent`
    process.env.CANARY_ESBUILD_OUTPUT_ROOT = ${JSON.stringify(OUTPUT_ROOT)};
    process.env.BUILD_PLUGIN_LIVE_DEBUGGER = 'true';
    process.env.BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY = 'false';
    await import('./bin/build.mjs');
`;

const SOURCE = outdent`
    export namespace Shapes {
        export const curve = (x: number): string => \`M\${x}\`;
    }
`;

describe('esbuild plugin canary helpers', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    const importCases = [
        {
            description: 'point a named import at the canary module',
            script: "import { build, context, default as esbuild } from 'esbuild';",
            expected: "import { build, context, default as esbuild } from './canary.mjs';",
        },
        {
            description: 'point every esbuild import at the canary module',
            script: 'import * as esbuild from "esbuild";\nimport { build } from \'esbuild\';',
            expected:
                "import * as esbuild from './canary.mjs';\nimport { build } from './canary.mjs';",
        },
        {
            description: 'leave other packages alone',
            script: "import { build } from 'esbuild';\nimport { glob } from 'esbuild-glob';",
            expected: "import { build } from './canary.mjs';\nimport { glob } from 'esbuild-glob';",
        },
    ];

    test.each(importCases)('should $description', ({ script, expected }) => {
        expect(importCanaryEsbuildModule(script, 'bin/build.mjs', './canary.mjs')).toBe(expected);
    });

    test('should reject a build script that does not import esbuild', () => {
        const script = "const esbuild = await import('esbuild');";

        expect(() => importCanaryEsbuildModule(script, 'bin/build.mjs', './canary.mjs')).toThrow(
            'Expected bin/build.mjs to import from "esbuild"',
        );
    });

    test('should add the plugin to every build and move its output under the output root', async () => {
        await rm(TEST_ROOT);
        // The fake package forwards to the real esbuild, which the generated module imports.
        const esbuildPath = require.resolve('esbuild');
        const buildScript = importCanaryEsbuildModule(
            BUILD_SCRIPT,
            'bin/build.mjs',
            './canary.mjs',
        );
        const canaryModule = getCanaryEsbuildModule(TEST_ROOT);
        const files = {
            'node_modules/esbuild/package.json': '{ "name": "esbuild", "main": "index.js" }',
            'node_modules/esbuild/index.js': `module.exports = require(${JSON.stringify(esbuildPath)});`,
            'node_modules/@datadog/esbuild-plugin/package.json':
                '{ "name": "@datadog/esbuild-plugin", "type": "module", "main": "index.js" }',
            'node_modules/@datadog/esbuild-plugin/index.js': FAKE_PLUGIN,
            'bin/canary.mjs': canaryModule,
            'bin/build.mjs': buildScript,
            'run.mjs': RUN_SCRIPT,
            'src/index.ts': SOURCE,
            'addons/fit/src/index.ts': SOURCE,
        };
        for (const [fileName, content] of Object.entries(files)) {
            const filePath = path.resolve(TEST_ROOT, fileName);
            await outputFile(filePath, content);
        }

        await execute('node', ['run.mjs'], TEST_ROOT);

        const pluginCalls = await readFile(PLUGIN_CALLS);
        const calls = pluginCalls
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const pluginOptions = {
            logLevel: 'info',
            liveDebugger: { enable: true, namedOnly: false },
        };
        expect(calls).toEqual([
            { options: pluginOptions, outfile: path.resolve(OUTPUT_ROOT, 'lib/index.mjs') },
            { options: pluginOptions, outdir: path.resolve(OUTPUT_ROOT, 'out') },
            { options: pluginOptions, outdir: path.resolve(OUTPUT_ROOT, 'addons/fit/out') },
        ]);
        const outputs = ['lib/index.mjs', 'out/index.js', 'addons/fit/out/index.js'];
        const missingOutputs = outputs.filter((output) => {
            const outputPath = path.resolve(OUTPUT_ROOT, output);
            return !existsSync(outputPath);
        });
        const strayOutputs = ['lib', 'out', 'addons/fit/out'].filter((directory) => {
            const directoryPath = path.resolve(TEST_ROOT, directory);
            return existsSync(directoryPath);
        });
        expect(missingOutputs).toEqual([]);
        expect(strayOutputs).toEqual([]);
    });
});

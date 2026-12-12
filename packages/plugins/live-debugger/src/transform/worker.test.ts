// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { TransformWorkerPool } from '@dd/core/helpers/workerPool';
import remapping from '@jridgewell/remapping';
import { build } from 'esbuild';
import fs from 'fs';
import { builtinModules } from 'module';
import os from 'os';
import path from 'path';

import type {
    InstrumentFileResult,
    LiveDebuggerWorkerInitData,
    LiveDebuggerWorkerTask,
} from './instrumentFile';
import { instrumentFile } from './instrumentFile';

const EXTERNAL_PACKAGES = [
    '@babel/parser',
    '@babel/traverse',
    '@babel/types',
    '@jridgewell/remapping',
    '@jridgewell/trace-mapping',
    'magic-string',
    'json-stream-stringify',
    'chalk',
    'picomatch',
];

describe('live-debugger built worker', () => {
    let tempDir = '';
    let builtWorkerPath = '';

    beforeAll(async () => {
        tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-ld-worker-test-')));
        builtWorkerPath = path.join(tempDir, 'live-debugger-worker.js');

        await build({
            entryPoints: [path.resolve(__dirname, './worker.ts')],
            outfile: builtWorkerPath,
            bundle: true,
            platform: 'node',
            format: 'cjs',
            external: [...builtinModules, ...EXTERNAL_PACKAGES],
        });
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('only emits Node built-in top-level requires before bootstrapWorkerRequire executes', () => {
        const src = fs.readFileSync(builtWorkerPath, 'utf-8');
        const bootstrapIdx = src.indexOf('bootstrapWorkerRequire');
        expect(bootstrapIdx).toBeGreaterThan(0);

        // Check static require("...") calls across the bundle outside lazy/runtime loaders
        const allStaticRequires = [...src.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(
            (m) => m[1],
        );
        // Optional peer deps are loaded lazily inside loadKnownPeerDep(), and
        // @jridgewell/remapping is loaded via workerRequire() after bootstrap.
        const forbiddenTopLevel = allStaticRequires.filter(
            (name) =>
                !builtinModules.includes(name) &&
                !['@babel/parser', '@babel/traverse', '@babel/types', 'magic-string'].includes(
                    name,
                ),
        );
        expect(forbiddenTopLevel).toEqual([]);
    });

    it('matches inline instrumentFile output and source map composition through TransformWorkerPool', async () => {
        const initData: LiveDebuggerWorkerInitData = {
            honorSkipComments: true,
            functionTypes: undefined,
            namedOnly: true,
            decorators: 'legacy',
            exceptionReplay: false,
        };

        const pool = new TransformWorkerPool<
            LiveDebuggerWorkerInitData,
            LiveDebuggerWorkerTask,
            InstrumentFileResult
        >({
            workerScriptPath: builtWorkerPath,
            issuerPath: __filename,
            initData,
            size: 2,
        });

        const instrumentedTask: LiveDebuggerWorkerTask = {
            code: 'export function greet(name) {\n  const msg = "hello " + name;\n  return msg;\n}\n',
            filePath: '/repo/src/greet.js',
            repositoryRoot: '/repo',
            hasUndefinedTopLevelThis: false,
            supportsOptionalChaining: true,
        };
        const unchangedTask: LiveDebuggerWorkerTask = {
            code: 'export const VERSION = "1.0.0";\n',
            filePath: '/repo/src/version.js',
            repositoryRoot: '/repo',
            hasUndefinedTopLevelThis: false,
            supportsOptionalChaining: true,
        };

        try {
            const [workerInstrumented, workerUnchanged] = await Promise.all([
                pool.run(instrumentedTask),
                pool.run(unchangedTask),
            ]);

            const inlineInstrumented = instrumentFile(instrumentedTask, initData, remapping);
            const inlineUnchanged = instrumentFile(unchangedTask, initData, remapping);

            expect(workerInstrumented).toEqual(inlineInstrumented);
            expect(workerInstrumented.unchanged).toBe(false);
            expect(workerUnchanged).toEqual(inlineUnchanged);
            expect(workerUnchanged.unchanged).toBe(true);
        } finally {
            await pool.terminateAll();
        }
    });
});

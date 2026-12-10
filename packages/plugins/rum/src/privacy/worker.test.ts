// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { instrument } from '@datadog/js-instrumentation-wasm';
import type { InstrumentationOptions } from '@datadog/js-instrumentation-wasm';
import { TransformWorkerPool } from '@dd/core/helpers/workerPool';
import { build } from 'esbuild';
import fs from 'fs';
import { builtinModules } from 'module';
import os from 'os';
import path from 'path';

import { buildTransformOptions } from './transform';
import type { RumPrivacyWorkerResult, RumPrivacyWorkerTask } from './worker';

describe('rum-privacy built worker', () => {
    let tempDir = '';
    let builtWorkerPath = '';

    beforeAll(async () => {
        tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rum-worker-test-')));
        builtWorkerPath = path.join(tempDir, 'rum-privacy-worker.js');

        await build({
            entryPoints: [path.resolve(__dirname, './worker.ts')],
            outfile: builtWorkerPath,
            bundle: true,
            platform: 'node',
            format: 'cjs',
            external: [...builtinModules, '@datadog/js-instrumentation-wasm', 'chalk'],
        });
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('only emits Node built-in static requires before bootstrapWorkerRequire executes', () => {
        const src = fs.readFileSync(builtWorkerPath, 'utf-8');
        const staticRequires = [...src.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map((m) => m[1]);
        const nonBuiltins = staticRequires.filter((name) => !builtinModules.includes(name));
        expect(nonBuiltins).toEqual([]);
    });

    it('matches inline instrument output for both instrumented and unchanged files', async () => {
        const transformOptions = buildTransformOptions('/*__PURE__*/((v)=>v)', 'rspack');

        const pool = new TransformWorkerPool<
            InstrumentationOptions,
            RumPrivacyWorkerTask,
            RumPrivacyWorkerResult
        >({
            workerScriptPath: builtWorkerPath,
            issuerPath: __filename,
            initData: transformOptions,
            size: 2,
        });

        const instrumentedCode = 'export function render() { return "Hello Dashboard Privacy"; }\n';
        const unchangedCode = 'export const count = 42;\n';

        try {
            const [workerInst, workerUnchanged] = await Promise.all([
                pool.run({ id: '/repo/src/a.js', code: instrumentedCode }),
                pool.run({ id: '/repo/src/b.js', code: unchangedCode }),
            ]);

            const inlineInst = instrument(
                { id: '/repo/src/a.js', code: instrumentedCode },
                transformOptions,
            );
            const inlineUnchanged = instrument(
                { id: '/repo/src/b.js', code: unchangedCode },
                transformOptions,
            );

            expect(workerInst).toEqual({
                unchanged: false,
                code: inlineInst.code,
                map: inlineInst.map,
                privacyDictionarySize: inlineInst.privacyDictionarySize,
            });
            expect(workerUnchanged).toEqual({
                unchanged: true,
                privacyDictionarySize: 0,
            });
            expect(inlineUnchanged.privacyDictionarySize).toBe(0);
        } finally {
            await pool.terminateAll();
        }
    });
});

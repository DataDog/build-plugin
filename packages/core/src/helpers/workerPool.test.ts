// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import fs from 'fs';
import os from 'os';
import path from 'path';

import {
    TransformWorkerPool,
    WorkerStartupError,
    WorkerTerminatedError,
    acquireSharedWorkerPool,
    getTransformWorkerCount,
    resolveWorkerScript,
} from './workerPool';

describe('TransformWorkerPool', () => {
    const savedEnv: Record<string, string | undefined> = {
        DD_BUILD_PLUGIN_WORKERS: process.env.DD_BUILD_PLUGIN_WORKERS,
        KUBERNETES_CPU_LIMIT: process.env.KUBERNETES_CPU_LIMIT,
        WORKERS: process.env.WORKERS,
    };
    let tempDir = '';
    let workerPath = '';

    beforeAll(() => {
        tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-worker-pool-')));
        workerPath = path.join(tempDir, 'echo-worker.js');
        fs.writeFileSync(
            workerPath,
            `
            const { parentPort, workerData } = require('worker_threads');
            parentPort.on('message', ({ taskId, payload }) => {
                if (payload.fail) {
                    parentPort.postMessage({
                        taskId,
                        ok: false,
                        error: { message: 'boom: ' + payload.value, name: 'TransformError' },
                    });
                    return;
                }
                parentPort.postMessage({
                    taskId,
                    ok: true,
                    result: workerData.initData.prefix + payload.value,
                });
            });
            `,
        );
    });

    afterEach(() => {
        for (const [key, val] of Object.entries(savedEnv)) {
            if (val === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = val;
            }
        }
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('processes tasks in parallel across worker threads and terminates cleanly', async () => {
        const pool = new TransformWorkerPool<
            { prefix: string },
            { value: number; fail?: boolean },
            string
        >({
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 'ok:' },
            size: 2,
            idleTimeoutMs: 5_000,
        });

        try {
            const results = await Promise.all([
                pool.run({ value: 1 }),
                pool.run({ value: 2 }),
                pool.run({ value: 3 }),
                pool.run({ value: 4 }),
            ]);
            expect(results).toEqual(['ok:1', 'ok:2', 'ok:3', 'ok:4']);
            expect(pool.activeWorkerCount).toBe(2);
        } finally {
            await pool.terminateAll();
        }
        expect(pool.activeWorkerCount).toBe(0);
    });

    it('propagates worker task errors and stays healthy for subsequent tasks', async () => {
        const pool = new TransformWorkerPool<
            { prefix: string },
            { value: number; fail?: boolean },
            string
        >({
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 'ok:' },
            size: 1,
        });

        try {
            await expect(pool.run({ value: 99, fail: true })).rejects.toMatchObject({
                name: 'TransformError',
                message: 'boom: 99',
            });
            await expect(pool.run({ value: 7 })).resolves.toBe('ok:7');
        } finally {
            await pool.terminateAll();
        }
    });

    it('recovers the slot and drains queued tasks when postMessage throws on non-cloneable input', async () => {
        const pool = new TransformWorkerPool<
            { prefix: string },
            { value: unknown; fail?: boolean },
            string
        >({
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 'ok:' },
            size: 1,
            idleTimeoutMs: 50,
        });

        try {
            // Immediate non-cloneable payload (a function) rejects without wedging the size-1 pool.
            await expect(pool.run({ value: () => 'not-cloneable' })).rejects.toThrow();
            await expect(pool.run({ value: 1 })).resolves.toBe('ok:1');

            // Queued non-cloneable payload behind an active task also recovers and drains subsequent tasks.
            const first = pool.run({ value: 2 });
            const bad = pool.run({ value: () => 'queued-not-cloneable' });
            const third = pool.run({ value: 3 });

            await expect(first).resolves.toBe('ok:2');
            await expect(bad).rejects.toThrow();
            await expect(third).resolves.toBe('ok:3');

            // Idle auto-termination still fires after recovery.
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(pool.activeWorkerCount).toBe(0);
        } finally {
            await pool.terminateAll();
        }
    });

    it('auto-terminates idle workers and lazily respawns on next task', async () => {
        const pool = new TransformWorkerPool<{ prefix: string }, { value: number }, string>({
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 'v:' },
            size: 1,
            idleTimeoutMs: 50,
        });

        try {
            await expect(pool.run({ value: 1 })).resolves.toBe('v:1');
            expect(pool.activeWorkerCount).toBe(1);

            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(pool.activeWorkerCount).toBe(0);

            await expect(pool.run({ value: 2 })).resolves.toBe('v:2');
            expect(pool.activeWorkerCount).toBe(1);
        } finally {
            await pool.terminateAll();
        }
    });

    it('is opt-in via DD_BUILD_PLUGIN_WORKERS and respects auto/explicit/CPU sizing rules', () => {
        // Disabled by default (opt-in) even when CPU budget is high.
        delete process.env.DD_BUILD_PLUGIN_WORKERS;
        process.env.WORKERS = '8';
        expect(getTransformWorkerCount()).toBe(0);

        process.env.DD_BUILD_PLUGIN_WORKERS = '0';
        expect(getTransformWorkerCount()).toBe(0);

        process.env.DD_BUILD_PLUGIN_WORKERS = 'false';
        expect(getTransformWorkerCount()).toBe(0);

        process.env.DD_BUILD_PLUGIN_WORKERS = 'invalid';
        expect(getTransformWorkerCount()).toBe(0);

        process.env.DD_BUILD_PLUGIN_WORKERS = '4';
        expect(getTransformWorkerCount()).toBe(4);

        // Opt-in auto-sizing with WORKERS / KUBERNETES_CPU_LIMIT
        process.env.DD_BUILD_PLUGIN_WORKERS = 'auto';
        process.env.WORKERS = '8';
        expect(getTransformWorkerCount()).toBe(4);

        process.env.DD_BUILD_PLUGIN_WORKERS = 'true';
        process.env.WORKERS = '2';
        expect(getTransformWorkerCount()).toBe(0);

        process.env.WORKERS = '32';
        expect(getTransformWorkerCount()).toBe(4);

        delete process.env.WORKERS;
        process.env.KUBERNETES_CPU_LIMIT = '6';
        expect(getTransformWorkerCount()).toBe(3);
    });

    it('preloads pnpPath via execArgv before Node reads a worker script inside a virtual/zip archive', async () => {
        // Simulate a Yarn PnP preload script that intercepts a non-existent `.zip` path
        // via Module._load / fs patching before Node loads the worker entry file.
        const fakePnpPath = path.join(tempDir, 'fake-pnp.cjs');
        const virtualZipWorkerPath = path.join(tempDir, 'pkg-cache.zip', 'zipped-worker.js');
        fs.writeFileSync(
            fakePnpPath,
            `
            const fs = require('fs');
            const Module = require('module');
            const target = ${JSON.stringify(virtualZipWorkerPath)};
            const realWorker = ${JSON.stringify(workerPath)};
            const origResolveFilename = Module._resolveFilename;
            Module._resolveFilename = function (request, ...rest) {
                if (request === target) return realWorker;
                return origResolveFilename.call(this, request, ...rest);
            };
            const origStatSync = fs.statSync;
            fs.statSync = function (p, ...rest) {
                if (p === target) return origStatSync.call(this, realWorker, ...rest);
                return origStatSync.call(this, p, ...rest);
            };
            `,
        );

        // Without pnpPath preloaded via execArgv, Node cannot open virtualZipWorkerPath.
        expect(fs.existsSync(virtualZipWorkerPath)).toBe(false);

        const pool = new TransformWorkerPool<{ prefix: string }, { value: number }, string>({
            workerScriptPath: virtualZipWorkerPath,
            pnpPath: fakePnpPath,
            issuerPath: __filename,
            initData: { prefix: 'zip:' },
            size: 1,
        });

        try {
            await expect(pool.run({ value: 42 })).resolves.toBe('zip:42');
        } finally {
            await pool.terminateAll();
        }
    });

    it('stops spawning after consecutive startup crashes and rejects queued/future tasks with WorkerStartupError', async () => {
        const spawnLogPath = path.join(tempDir, 'crash-spawns.txt');
        const crashingWorkerPath = path.join(tempDir, 'crashing-worker.js');
        fs.writeFileSync(
            crashingWorkerPath,
            `
            const fs = require('fs');
            fs.appendFileSync(${JSON.stringify(spawnLogPath)}, 'spawn\\n');
            throw new Error('simulated startup failure');
            `,
        );

        const pool = new TransformWorkerPool<Record<string, never>, { value: number }, string>({
            workerScriptPath: crashingWorkerPath,
            issuerPath: __filename,
            initData: {},
            size: 1,
            maxStartupFailures: 2,
        });

        try {
            const results = await Promise.allSettled([
                pool.run({ value: 1 }),
                pool.run({ value: 2 }),
                pool.run({ value: 3 }),
                pool.run({ value: 4 }),
                pool.run({ value: 5 }),
            ]);

            expect(results.map((r) => r.status)).toEqual(Array(5).fill('rejected'));
            const reasons = results.map((r) => (r.status === 'rejected' ? r.reason : undefined));
            for (const reason of reasons) {
                expect(reason).toBeInstanceOf(WorkerStartupError);
            }
            expect(pool.isBroken).toBe(true);

            // Subsequent calls reject immediately with WorkerStartupError without spawning.
            await expect(pool.run({ value: 6 })).rejects.toBeInstanceOf(WorkerStartupError);

            const spawnCount = fs.readFileSync(spawnLogPath, 'utf-8').trim().split('\n').length;
            expect(spawnCount).toBe(2);
        } finally {
            await pool.terminateAll();
        }
    });

    it('rejects in-flight and queued tasks with WorkerTerminatedError on terminateAll()', async () => {
        const slowWorkerPath = path.join(tempDir, 'slow-worker.js');
        fs.writeFileSync(
            slowWorkerPath,
            `
            const { parentPort } = require('worker_threads');
            parentPort.on('message', ({ taskId }) => {
                setTimeout(() => {
                    parentPort.postMessage({ taskId, ok: true, result: 'done' });
                }, 5000);
            });
            `,
        );

        const pool = new TransformWorkerPool<Record<string, never>, { value: number }, string>({
            workerScriptPath: slowWorkerPath,
            issuerPath: __filename,
            initData: {},
            size: 1,
        });

        const r1 = pool.run({ value: 1 }).catch((err: unknown) => err);
        const r2 = pool.run({ value: 2 }).catch((err: unknown) => err);
        await pool.terminateAll();

        expect(await r1).toBeInstanceOf(WorkerTerminatedError);
        expect(await r2).toBeInstanceOf(WorkerTerminatedError);
    });

    it('shares one process-wide pool across acquireSharedWorkerPool holders until the last release()', async () => {
        const key = `shared-test:${Date.now()}`;
        const h1 = acquireSharedWorkerPool<{ prefix: string }, { value: number }, string>(key, {
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 's:' },
            size: 2,
        });
        const h2 = acquireSharedWorkerPool<{ prefix: string }, { value: number }, string>(key, {
            workerScriptPath: workerPath,
            issuerPath: __filename,
            initData: { prefix: 's:' },
            size: 2,
        });

        try {
            await expect(h1.run({ value: 1 })).resolves.toBe('s:1');
            // Releasing the first holder keeps the shared pool alive for the second.
            await h1.release();
            await h1.release(); // idempotent
            await expect(h2.run({ value: 2 })).resolves.toBe('s:2');
        } finally {
            await h2.release();
        }
    });

    it('resolves existing worker scripts and returns undefined when missing', () => {
        expect(resolveWorkerScript(tempDir, 'echo-worker.js', __filename)).toEqual({
            workerScriptPath: workerPath,
            pnpPath: undefined,
        });
        expect(resolveWorkerScript(tempDir, 'missing-worker.js', __filename)).toBeUndefined();
    });
});

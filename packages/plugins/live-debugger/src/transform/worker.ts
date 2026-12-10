// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type {
    WorkerBootstrapData,
    WorkerRequestMessage,
    WorkerResponseMessage,
} from '@dd/core/helpers/workerPool';
import { bootstrapWorkerRequire } from '@dd/core/helpers/workerPool';
import { parentPort, workerData } from 'worker_threads';

import { setTransformRequire } from './index';
import type {
    InstrumentFileResult,
    LiveDebuggerWorkerInitData,
    LiveDebuggerWorkerTask,
    RemappingFn,
} from './instrumentFile';
import { instrumentFile } from './instrumentFile';

if (!parentPort) {
    throw new Error('live-debugger-worker must be executed inside a worker_threads Worker');
}

const data = workerData as WorkerBootstrapData<LiveDebuggerWorkerInitData>;
const workerRequire = bootstrapWorkerRequire(data);
setTransformRequire(workerRequire);

const remappingMod = workerRequire('@jridgewell/remapping') as
    | RemappingFn
    | { default: RemappingFn };
const remapping = typeof remappingMod === 'function' ? remappingMod : remappingMod.default;
const initData = data.initData;

parentPort.on('message', (message: WorkerRequestMessage<LiveDebuggerWorkerTask>) => {
    const { taskId, payload } = message;
    try {
        const result = instrumentFile(payload, initData, remapping);
        const response: WorkerResponseMessage<InstrumentFileResult> = {
            taskId,
            ok: true,
            result,
        };
        parentPort!.postMessage(response);
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const response: WorkerResponseMessage<InstrumentFileResult> = {
            taskId,
            ok: false,
            error: {
                message: err.message,
                name: err.name,
                stack: err.stack,
            },
        };
        parentPort!.postMessage(response);
    }
});

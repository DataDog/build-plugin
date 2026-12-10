// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

/* global globalThis */

// Runs one backend function call in its own process, forked by the dev server's local execution.
// Modules come from the dev server over IPC; `$.Actions` calls go back to it for scope checks and credentials.

import nodeModule from 'node:module';
import type { Writable } from 'node:stream';

import { CONNECTION_LABELS_UPGRADE_MESSAGE } from '../backend/connection-labels';

import { withPermissionHint } from './local-execution-limits';
import type { ChildMessage, ChildStartConfig, ParentMessage } from './local-execution-protocol';
import { isParentMessage } from './local-execution-protocol';
import type { ActionCallArgs } from './local-execution-shared';
import {
    assertJsonRoundTrippable,
    assertNoSelfDeclaredScope,
    callBackendFunction,
    describeError,
    FunctionThrewError,
    isIndexableRecord,
    makeActionsProxy,
    returnValueSubject,
    serializeActionInputs,
    validateActionCallShape,
} from './local-execution-shared';

type ModuleRunnerInstance = { import(url: string): Promise<Record<string, unknown>> };
type CreateImportMeta = (modulePath: string) => unknown;
type ModuleRunnerOptions = {
    transport: { invoke(payload: unknown): Promise<unknown> };
    hmr: false;
    createImportMeta?: CreateImportMeta;
};
type ModuleRunnerModule = {
    ModuleRunner: new (options: ModuleRunnerOptions, evaluator: unknown) => ModuleRunnerInstance;
    ESModulesEvaluator: new () => unknown;
    createNodeImportMeta: CreateImportMeta;
};

type Settle = { resolve(value: unknown): void; reject(reason: unknown): void };

const send = process.send?.bind(process);
let nextRequestId = 0;
const pendingInvokes = new Map<number, Settle>();
const pendingActions = new Map<number, Settle>();

function sendMessage(message: ChildMessage): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!send) {
            reject(new Error('Local execution child process has no IPC channel.'));
            return;
        }
        send(message, undefined, undefined, (error: Error | null) =>
            error ? reject(error) : resolve(),
        );
    });
}

function request(
    pending: Map<number, Settle>,
    id: number,
    message: ChildMessage,
): Promise<unknown> {
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        sendMessage(message).catch((error: Error) => {
            pending.delete(id);
            reject(error);
        });
    });
}

function invoke(payload: unknown): Promise<unknown> {
    const id = ++nextRequestId;
    return request(pendingInvokes, id, { type: 'invoke', id, payload });
}

async function dispatchAction(
    actionId: string,
    call: Partial<ActionCallArgs>,
    description: string,
): Promise<unknown> {
    const { inputs, connectionId } = validateActionCallShape(call, description);
    const serializedInputs = serializeActionInputs(inputs, description);
    assertNoSelfDeclaredScope(serializedInputs, description);
    const id = ++nextRequestId;
    return request(pendingActions, id, {
        type: 'action',
        id,
        actionId,
        description,
        inputs: serializedInputs,
        ...(connectionId === undefined ? {} : { connectionId }),
    });
}

function onParentMessage(message: ParentMessage): void {
    if (message.type === 'start') {
        run(message.config).catch(() => {});
    } else if (message.type === 'invoke-result') {
        pendingInvokes.get(message.id)?.resolve(message.response);
        pendingInvokes.delete(message.id);
    } else if (message.type === 'action-result') {
        const settle = pendingActions.get(message.id);
        pendingActions.delete(message.id);
        if (message.ok) {
            settle?.resolve(message.value);
        } else {
            const failure = message.thrownString ? message.message : new Error(message.message);
            settle?.reject(failure);
        }
    }
}

/** The same action-catalog swap the generated entry imports, or a refusal of label calls without it. */
async function loadConnectionLabelSwap(
    runner: ModuleRunnerInstance,
    config: ChildStartConfig,
    $: Record<string, unknown>,
): Promise<(call: Record<string, unknown>) => unknown> {
    if (config.connectionLabelsInstalled) {
        const connectionLabels = await runner.import('@datadog/action-catalog/connection-labels');
        const { readResolvedConnections, swapConnectionLabel } = connectionLabels;
        if (
            typeof readResolvedConnections === 'function' &&
            typeof swapConnectionLabel === 'function'
        ) {
            // Read once before the function runs, as the generated entry does.
            const resolvedConnections: unknown = readResolvedConnections($);
            return (call) => swapConnectionLabel(call, resolvedConnections);
        }
    }
    return (call) => {
        if ('connectionLabel' in call) {
            throw new Error(CONNECTION_LABELS_UPGRADE_MESSAGE);
        }
        return call;
    };
}

async function registerSdkAdapters(
    runner: ModuleRunnerInstance,
    config: ChildStartConfig,
    $: Record<string, unknown>,
): Promise<void> {
    if (config.actionCatalogInstalled) {
        const actionExecution = await runner.import('@datadog/action-catalog/action-execution');
        const { setExecuteActionImplementation } = actionExecution;
        if (typeof setExecuteActionImplementation === 'function') {
            const swapLabel = await loadConnectionLabelSwap(runner, config, $);
            setExecuteActionImplementation(async (actionId: string, actionRequest: unknown) => {
                const call = isIndexableRecord(actionRequest) ? actionRequest : {};
                const swappedCall = swapLabel(call);
                const dispatchedCall = isIndexableRecord(swappedCall) ? swappedCall : {};
                return dispatchAction(actionId, dispatchedCall, `"${actionId}"`);
            });
        }
    }
    if (config.appsBackendInstalled) {
        const [jsFunctionWithActions, runtime] = await Promise.all([
            runner.import('@datadog/apps-backend/runtime/jsFunctionWithActions'),
            runner.import('@datadog/apps-backend/runtime'),
        ]);
        const { buildRuntimeFromJsFunctionWithActions } = jsFunctionWithActions;
        const { setBackend } = runtime;
        if (
            typeof buildRuntimeFromJsFunctionWithActions === 'function' &&
            typeof setBackend === 'function'
        ) {
            const backend = buildRuntimeFromJsFunctionWithActions($);
            setBackend(backend);
        }
    }
}

const writeStdout = process.stdout.write;
const writeStderr = process.stderr.write;

// A write callback fires once earlier writes are flushed, which a pipe on macOS does asynchronously.
// Uses the original write, and gives up after a while, in case the call replaced or broke it.
function flush(stream: Writable, write: Writable['write'], timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        Reflect.apply(write, stream, [
            '',
            () => {
                clearTimeout(timer);
                resolve();
            },
        ]);
    });
}

async function load(config: ChildStartConfig): Promise<unknown> {
    for (const [name, value] of config.environment ?? []) {
        if (!Object.hasOwn(process.env, name)) {
            process.env[name] = value;
        }
    }
    const { ModuleRunner, ESModulesEvaluator, createNodeImportMeta }: ModuleRunnerModule =
        await import(config.moduleRunnerUrl);
    // Declared, so top-level code reading `$` sees undefined as in production rather than a ReferenceError.
    Reflect.set(globalThis, '$', undefined);
    const evaluator = new ESModulesEvaluator();
    // Without `module.registerHooks`, Vite resolves it on a hooks thread, which the permission model refuses.
    const resolvesImportMeta = !('permission' in process) || 'registerHooks' in nodeModule;
    // Without it, Vite's runner gives modules an import.meta.resolve that always throws.
    const runnerOptions: ModuleRunnerOptions = {
        transport: { invoke },
        hmr: false,
        ...(resolvesImportMeta && { createImportMeta: createNodeImportMeta }),
    };
    const runner = new ModuleRunner(runnerOptions, evaluator);
    const mod = await runner.import(config.entryUrl);
    const fn = mod[config.functionName];
    if (typeof fn !== 'function') {
        throw new Error(
            `"${config.functionName}" is not a function exported from ${config.entryPath}`,
        );
    }
    const $ = {
        ...config.runtimeContext,
        backendFunctionArgs: config.args,
        Actions: makeActionsProxy(dispatchAction),
    };
    Reflect.set(globalThis, '$', $);
    await registerSdkAdapters(runner, config, $);
    await sendMessage({ type: 'loaded' });
    const returned = await callBackendFunction(async () => {
        try {
            return await fn(...config.args);
        } catch (error) {
            throw withPermissionHint(error);
        }
    });
    const subject = returnValueSubject(config.functionName);
    return assertJsonRoundTrippable(returned, subject);
}

async function run(config: ChildStartConfig): Promise<void> {
    let outcome: ChildMessage;
    try {
        const data = await load(config);
        outcome = { type: 'result', data };
    } catch (error) {
        const failure = withPermissionHint(error);
        outcome = {
            type: 'error',
            message: describeError(failure),
            ...(failure instanceof FunctionThrewError && { detail: failure.detail }),
        };
    }
    const stdoutFlushed = flush(process.stdout, writeStdout, config.flushTimeoutMs);
    const stderrFlushed = flush(process.stderr, writeStderr, config.flushTimeoutMs);
    await Promise.all([stdoutFlushed, stderrFlushed]);
    await sendMessage(outcome);
}

// A dev server that exits or restarts leaves no call running on its own.
process.on('disconnect', () => process.exit(1));

process.on('message', (message: unknown) => {
    if (isParentMessage(message)) {
        onParentMessage(message);
    }
});

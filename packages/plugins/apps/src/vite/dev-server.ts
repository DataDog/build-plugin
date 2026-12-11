// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

/* eslint-disable no-await-in-loop */

import { realpath } from '@dd/core/helpers/fs';
import { formatDuration } from '@dd/core/helpers/strings';
import type { AuthOptionsWithDefaults, Logger } from '@dd/core/types';
import { randomUUID } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import type { build } from 'vite';

import type { AppIdentity } from '../app-identity';
import { AUTH_GUIDANCE } from '../auth';
import type { DoAuthenticatedRequest } from '../auth';
import type { ExtractedConnections } from '../backend/ast-parsing/extract-connection-ids-from-module-graph';
import type { RunBackendStaticChecks } from '../backend/ast-parsing/run-backend-static-checks';
import { mergeAllowedConnectionIds } from '../backend/connection-ids';
import type { ConnectionLabelFields } from '../backend/connection-labels';
import { toConnectionLabelFields } from '../backend/connection-labels';
import { encodeQueryName } from '../backend/encodeQueryName';
import { DEBUG_BUNDLE_PATH } from '../backend/protocol';
import type {
    DebugBundleResponse,
    ExecuteActionByFileRequest,
    ExecuteActionRequest,
    ExecuteActionResponse,
} from '../backend/protocol';
import type { BackendFunction, BackendOutputs, BuiltBackendFunction } from '../backend/types';
import { generateDevVirtualEntryContent } from '../backend/virtual-entry';
import { BACKEND_FILE_RE, DEV_VERIFY_MODE } from '../constants';
import type { LongPollingOptions } from '../types';

import { createBackendConnectionIdCollector } from './backend-connection-id-collector';
import { createBackendStaticChecksPlugin } from './backend-static-checks-plugin';
import { getBaseBackendBuildConfig, withProductionSettings } from './build-config';
import { loadConnectionLabelsHelper } from './connection-labels-helper';
import type { HostCheck } from './dev-server-request-guard';
import { checkDevServerRequest } from './dev-server-request-guard';
import type { LocalExecutor } from './local-execution-process';
import { FunctionThrewError, throwActionFailure } from './local-execution-shared';
import type { ExecuteAction, GetRuntimeContext } from './local-execution';
import { DEFAULT_TIMEOUT_MS } from './local-execution';
import { getMaxRetryDelayMs } from './retry-delay';

interface BundleResult {
    func: BuiltBackendFunction;
    code: string;
}

type BundleFn = (func: BackendFunction) => Promise<BundleResult>;

const DEV_VIRTUAL_PREFIX = 'virtual:dd-backend-dev:';

export const DEBUG_BUNDLE_ROUTE = DEBUG_BUNDLE_PATH;
export const EXECUTE_ACTION_ROUTE = '/__dd/executeAction';
export const EXECUTE_ACTION_VIA_CLOUD_ROUTE = '/__dd/executeActionViaCloud';

// Caps the warned set so requests cycling through Host values can't grow it without bound.
export const MAX_WARNED_REJECTIONS = 32;
export const REJECTION_WARNINGS_CAPPED_MESSAGE =
    "Further rejections are only logged with the Datadog plugin's `logLevel: 'debug'`.";

export const DEV_SERVER_ROUTES = [
    DEBUG_BUNDLE_ROUTE,
    EXECUTE_ACTION_ROUTE,
    EXECUTE_ACTION_VIA_CLOUD_ROUTE,
] as const;

type DevServerRoute = (typeof DEV_SERVER_ROUTES)[number];

// Untrusted JSON, so every field is checked before use.
type RequestBody = Partial<ExecuteActionRequest & ExecuteActionByFileRequest>;

/** Finds the function a request names, or throws an `HttpError` saying why it can't. */
type FindFunction = (request: RequestBody) => Promise<BackendFunction>;

type RouteHandler = (req: IncomingMessage, res: ServerResponse, findFunction: FindFunction) => void;

function isDevServerRoute(url: string | undefined): url is DevServerRoute {
    return DEV_SERVER_ROUTES.some((route) => route === url);
}

type AuthConfig = AuthOptionsWithDefaults;
type LongPollingConfig = Required<LongPollingOptions>;

export type QueryMeta = {
    appId?: string;
    appName?: string;
    connectionEnvId?: string;
    isHighCodeApp: true;
    isDeployed: false;
    viewContext: { type: 'high_code_local_dev' | 'high_code_dev_verify' };
};

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
export const CONNECTION_ENV_ID_VARIABLES =
    'DD_APPS_CONNECTION_ENV_ID (or DATADOG_APPS_CONNECTION_ENV_ID)';

// Upload adopts the identifier as the app ID only when it's a canonical, non-nil UUID.
export function getQueryMeta(
    app: AppIdentity,
    mode: string,
    connectionEnvId: string | undefined,
): QueryMeta {
    const { identifier, name } = app;
    const isAppId =
        identifier !== undefined && CANONICAL_UUID.test(identifier) && identifier !== NIL_UUID;
    // Thrown rather than dropped, since running the default environment instead would mislead.
    if (connectionEnvId !== undefined) {
        if (!CANONICAL_UUID.test(connectionEnvId)) {
            throw new Error(
                `${CONNECTION_ENV_ID_VARIABLES} must be a connection environment ID (a lowercase UUID), but it is "${connectionEnvId}".`,
            );
        }
        if (!isAppId) {
            throw new Error(
                `${CONNECTION_ENV_ID_VARIABLES} selects a connection environment of an uploaded app, but this app has no app ID. Set "id" in datadog-app.config.json to the app's ID, or unset the variable.`,
            );
        }
    }
    return {
        ...(isAppId && { appId: identifier }),
        ...(name !== undefined && { appName: name }),
        ...(connectionEnvId !== undefined && { connectionEnvId }),
        isHighCodeApp: true,
        isDeployed: false,
        viewContext: {
            type: mode === DEV_VERIFY_MODE ? 'high_code_dev_verify' : 'high_code_local_dev',
        },
    };
}

const RUNTIME_CONTEXT_SCRIPT = `export async function main($) {
    return $;
}`;
const RUNTIME_CONTEXT_DISPLAY_NAME = 'Datadog Apps local runtime context';
const RUNTIME_CONTEXT_TIMEOUT_MS = 60_000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
            onAbort();
        }
    });
}

// Structural check: the rejection is a DOMException from undici's realm, so
// `instanceof` fails across realms (vm contexts, Jest).
function isAbortError(error: unknown): boolean {
    if (error === null || typeof error !== 'object' || !('name' in error)) {
        return false;
    }

    return error.name === 'TimeoutError' || error.name === 'AbortError';
}

// Equal jitter (half fixed, half random) so the delay keeps a floor.
export function getRetryDelay(attempt: number, config: LongPollingConfig): number {
    const backoffDelay = getMaxRetryDelayMs(attempt, config.exponentialBackoff);

    return config.jitter ? backoffDelay / 2 + Math.random() * (backoffDelay / 2) : backoffDelay;
}

/**
 * Format a BackendFunction for display in log/error messages.
 */
export function formatRef(func: BackendFunction): string {
    return `${func.relativePath}/${func.name}`;
}

/**
 * Parse JSON body from an incoming request stream.
 */
function parseRequestBody(req: IncomingMessage): Promise<RequestBody> {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk: Buffer) => {
            body += chunk.toString();
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(body));
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * Bundle a backend function using Vite's build API (Rollup under the hood).
 * Uses write: false to produce an in-memory bundle with no temp files.
 */
async function bundleBackendFunction(
    viteBuild: typeof build,
    serverConditions: readonly string[],
    func: BackendFunction,
    projectRoot: string,
    configuredAllowedConnectionIds: string[] = [],
    log: Logger,
    runStaticChecks: RunBackendStaticChecks,
): Promise<BundleResult> {
    const displayName = formatRef(func);
    const virtualId = `${DEV_VIRTUAL_PREFIX}${displayName}`;
    const connectionLabelsLoad = await loadConnectionLabelsHelper(projectRoot);
    const virtualContent = generateDevVirtualEntryContent(
        func.name,
        func.absolutePath,
        projectRoot,
        connectionLabelsLoad.helper !== undefined,
    );
    const connectionIdCollector = createBackendConnectionIdCollector(
        func.absolutePath,
        projectRoot,
        connectionLabelsLoad.labelRule,
    );

    log.debug(`Bundling backend function "${displayName}" from ${func.absolutePath}`);

    const hasConfiguredCredentials = configuredAllowedConnectionIds.length > 0;
    const runChecksForRequest: RunBackendStaticChecks = (ast, filePath, scopeAnalysis) => {
        runStaticChecks(ast, filePath, scopeAnalysis, hasConfiguredCredentials);
    };
    const staticChecksPlugin = createBackendStaticChecksPlugin(
        projectRoot,
        runChecksForRequest,
        connectionIdCollector.getModuleRecords,
    );
    const devBaseConfig = getBaseBackendBuildConfig(projectRoot, { [virtualId]: virtualContent }, [
        connectionIdCollector.plugin,
        staticChecksPlugin,
    ]);
    const baseConfig = withProductionSettings(devBaseConfig, serverConditions);

    // Dev: build a single function in-memory per request so we can send the
    // bundled script to the Datadog API without writing temp files.
    // Uses a plain "virtual:" prefix instead of \0 because Rollup generates
    // empty chunks when \0-prefixed IDs are used as input entries.
    const result = await viteBuild({
        ...baseConfig,
        build: {
            ...baseConfig.build,
            write: false,
            rollupOptions: {
                ...baseConfig.build.rollupOptions,
                input: virtualId,
                output: baseConfig.build.rollupOptions.output,
            },
        },
    });

    const output = Array.isArray(result) ? result[0] : result;

    if (!('output' in output)) {
        throw new Error(`Unexpected vite.build result for "${displayName}"`);
    }

    const code = output.output[0].type === 'chunk' ? output.output[0].code : '';
    const { connectionIds, connectionLabels } = connectionIdCollector.getConnections();
    const allowedConnectionIds = mergeAllowedConnectionIds(
        configuredAllowedConnectionIds,
        connectionIds,
    );
    const enrichedFunc = {
        ...func,
        allowedConnectionIds,
        connectionLabels,
    };
    log.debug(`Bundled "${displayName}" (${code.length} bytes)`);

    return { func: enrichedFunc, code };
}

/**
 * Submits a query to Datadog's `preview-async` endpoint and long-polls until it resolves,
 * returning the raw `outputs`. `querySpec` is either the `jsFunctionWithActions` wrapper or
 * a single action's `{fqn, inputs}` — `submitQuery` doesn't care which. `labelFields` tells
 * the server which connection labels to resolve into `$`, as an uploaded query's do.
 */
async function submitQuery(
    querySpec: Record<string, unknown>,
    labelFields: ConnectionLabelFields | undefined,
    displayName: string,
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
    signal?: AbortSignal,
): Promise<unknown> {
    const endpoint = `https://api.${auth.site}/api/v2/app-builder/queries/preview-async`;

    log.debug(`Calling Datadog API: ${endpoint}`);

    const body = JSON.stringify({
        data: {
            type: 'queries',
            attributes: {
                query: {
                    id: randomUUID(),
                    name: displayName,
                    type: 'action',
                    properties: {
                        spec: querySpec,
                        onlyTriggerManually: true,
                        ...labelFields,
                    },
                },
                template_params: {},
            },
        },
        meta: queryMeta,
    });

    const initialResult = await doAuthenticatedRequest<{ data?: { id?: string } }>({
        url: endpoint,
        method: 'POST',
        type: 'json',
        signal,
        getData: () => ({
            data: body,
            headers: { 'Content-Type': 'application/json' },
        }),
    });

    const receiptId = initialResult.data?.id;

    if (!receiptId) {
        throw new Error('No receipt ID returned from Datadog API');
    }

    log.debug(`Query execution started with receipt: ${receiptId}`);

    return pollQueryExecution(receiptId, auth, doAuthenticatedRequest, longPolling, log, signal);
}

export function oversizedBundleMessage(
    displayName: string,
    length: number,
    rejection: string,
): string {
    return `Backend function "${displayName}" is larger than production accepts: its minified bundle is ${length} characters, and Datadog answered "${rejection}". Shrink the bundle, for example by splitting the function or moving large data out of it.`;
}

// Datadog rejects a script over the action's maxLength as an invalid `script` input, the only
// constraint on that field a string can break. doRequest's message lists each error's fields.
function asOversizedBundleError(
    error: unknown,
    displayName: string,
    script: string,
): OversizedBundleError | undefined {
    if (!(error instanceof Error) || !error.message.startsWith('HTTP 400 ')) {
        return undefined;
    }
    const isInputRejection = error.message.includes('code: INVALID_INPUT_PARAMETER');
    const rejection = /(?:^|\s)(\.script: [^\n]*)/.exec(error.message)?.[1];
    if (!isInputRejection || !rejection) {
        return undefined;
    }
    // Datadog counts code points, as JSON Schema's maxLength does.
    const length = Array.from(script).length;
    const message = oversizedBundleMessage(displayName, length, rejection);
    return new OversizedBundleError(message, displayName);
}

/** Executes a script via Datadog's app-builder queries API — the production round trip, wrapping the whole script as a `jsFunctionWithActions` query. */
async function executeScriptViaDatadog(
    scriptBody: string,
    func: BuiltBackendFunction,
    args: unknown[],
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
): Promise<BackendOutputs> {
    const displayName = formatRef(func);
    const labelFields = toConnectionLabelFields(func.connectionLabels);

    const outputs = await submitQuery(
        {
            fqn: 'com.datadoghq.datatransformation.jsFunctionWithActions',
            inputs: {
                script: scriptBody,
                allowedConnectionIds: func.allowedConnectionIds,
                context: { backendFunctionArgs: args },
            },
        },
        labelFields,
        displayName,
        queryMeta,
        auth,
        doAuthenticatedRequest,
        longPolling,
        log,
    ).catch((error: unknown) => {
        throw asOversizedBundleError(error, displayName, scriptBody) ?? error;
    });

    if (typeof outputs !== 'object' || outputs === null || !('data' in outputs)) {
        throw new Error('Query execution completed without a "data" field in its outputs');
    }
    return outputs;
}

/** Callers that arrive while a run with the same key is in flight share its result instead of starting their own. */
function shareInFlight<T>(): (key: string, run: () => Promise<T>) => Promise<T> {
    const pendingByKey = new Map<string, Promise<T>>();
    return (key, run) => {
        let pending = pendingByKey.get(key);
        if (!pending) {
            pending = run().finally(() => {
                pendingByKey.delete(key);
            });
            pendingByKey.set(key, pending);
        }
        return pending;
    };
}

/**
 * Resolves the serializable `$` context exposed by an authenticated preview execution. The
 * platform response is deliberately kept opaque here; local-execution validates the identity
 * fields it needs before loading customer code and overlays invocation-owned fields locally.
 */
function makeGetRuntimeContextRemotely(
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
): GetRuntimeContext {
    return async (labelFields) => {
        const controller = new AbortController();
        const timeoutError = new Error(
            `Runtime context hydration timed out after ${RUNTIME_CONTEXT_TIMEOUT_MS}ms`,
        );
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                controller.abort(timeoutError);
                reject(timeoutError);
            }, RUNTIME_CONTEXT_TIMEOUT_MS);
        });
        try {
            // The request signal cancels active fetches and our own retry delays. Racing the whole
            // operation also fails the call on time if doRequest is already sleeping inside
            // async-retry, whose backoff timer does not observe AbortSignal.
            const outputs = await Promise.race([
                submitQuery(
                    {
                        fqn: 'com.datadoghq.datatransformation.jsFunctionWithActions',
                        inputs: {
                            script: RUNTIME_CONTEXT_SCRIPT,
                            allowedConnectionIds: [],
                            context: {},
                        },
                    },
                    labelFields,
                    RUNTIME_CONTEXT_DISPLAY_NAME,
                    queryMeta,
                    auth,
                    doAuthenticatedRequest,
                    longPolling,
                    log,
                    controller.signal,
                ),
                deadline,
            ]);

            if (typeof outputs !== 'object' || outputs === null || !('data' in outputs)) {
                throw new Error(
                    'Runtime context hydration completed without a "data" field in its outputs',
                );
            }
            return outputs.data;
        } catch (error: unknown) {
            if (controller.signal.aborted) {
                throw controller.signal.reason;
            }
            throw error;
        } finally {
            if (timeout !== undefined) {
                clearTimeout(timeout);
            }
        }
    };
}

/** Submits a single-action `preview-async` query per `$.Actions` call and logs its outcome, since production's equivalent signal never reaches the `npm run dev` console. Callers must have already confirmed auth is configured (see `createDevServerMiddleware`). */
function makeExecuteActionRemotely(
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
): ExecuteAction {
    return async (
        fqn: string,
        inputs: unknown,
        connectionId: string | undefined,
    ): Promise<unknown> => {
        try {
            const startTime = Date.now();
            const querySpec =
                connectionId !== undefined ? { fqn, inputs, connectionId } : { fqn, inputs };
            const result = await submitQuery(
                querySpec,
                undefined,
                fqn,
                queryMeta,
                auth,
                doAuthenticatedRequest,
                longPolling,
                log,
            );
            const elapsedMs = Date.now() - startTime;
            const duration = formatDuration(elapsedMs);
            // Size only: action responses can be megabytes and carry other users' PII.
            const serializedResult = JSON.stringify(result);
            const resultByteLength = Buffer.byteLength(serializedResult);
            log.debug(
                `$.Actions call to "${fqn}" succeeded in ${duration} (${resultByteLength} bytes)`,
            );
            return result;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            log.error(`$.Actions call to "${fqn}" failed: ${message}`);
            if (error instanceof QueryExecutionError) {
                throwActionFailure(error.detail);
            }
            throw error;
        }
    };
}

/** A query that ran and failed; `detail` is what a deployed `$.Actions` call rejects with. */
class QueryExecutionError extends Error {
    readonly detail: string;
    constructor(details: string) {
        super(details ? `Query execution failed: ${details}` : 'Query execution failed');
        this.detail = details || this.message;
    }
}

interface PollResult {
    data?: { attributes?: { done?: boolean; outputs?: unknown } };
    errors?: Array<{ detail?: string; title?: string }>;
}

/**
 * Long-polls until a submitted query completes or times out, returning the raw `outputs` —
 * shape varies by query type, so callers interpret it. The server holds each poll open ~30s
 * and responds `done: false` on timeout; this loop only handles that re-polling, since
 * `doRequest` already retries transient HTTP failures.
 */
async function pollQueryExecution(
    receiptId: string,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
    signal?: AbortSignal,
): Promise<unknown> {
    const endpoint = `https://api.${auth.site}/api/v2/app-builder/queries/execution-long-polling/${receiptId}`;
    const { maxRetries, timeoutMs } = longPolling;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        if (attempt > 0) {
            const retryDelay = getRetryDelay(attempt, longPolling);
            log.debug(`Waiting ${Math.round(retryDelay)}ms before long-poll retry...`);
            await delay(retryDelay, signal);
        }

        log.debug(`Long-poll attempt ${attempt + 1}/${maxRetries}...`);

        let result: PollResult;
        try {
            const attemptTimeoutSignal = AbortSignal.timeout(timeoutMs);
            const requestSignal = signal
                ? AbortSignal.any([signal, attemptTimeoutSignal])
                : attemptTimeoutSignal;
            result = await doAuthenticatedRequest<PollResult>({
                url: endpoint,
                type: 'json',
                // Bounds the whole call, doRequest's internal retries included.
                signal: requestSignal,
            });
        } catch (error: unknown) {
            if (signal?.aborted) {
                throw signal.reason;
            }
            // A stall is recoverable: the receipt stays valid, so poll again.
            if (!isAbortError(error)) {
                throw error;
            }
            log.debug(`Long-poll attempt ${attempt + 1} timed out after ${timeoutMs}ms`);
            continue;
        }

        // Check for error responses.
        if (result.errors?.length) {
            const details = result.errors
                .map((e) => e.detail || e.title)
                .filter(Boolean)
                .join('; ');
            throw new QueryExecutionError(details);
        }

        const attrs = result.data?.attributes;
        log.debug(`Long-poll response, done: ${attrs?.done}`);

        if (attrs?.done) {
            if (attrs.outputs === undefined || attrs.outputs === null) {
                throw new Error('Query execution completed without outputs');
            }
            return attrs.outputs;
        }

        // `done: false` means the server-side window expired; retry.
    }

    throw new Error('Query execution timed out');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
    const serializedBody = JSON.stringify(body);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json');
    res.end(serializedBody);
}

/**
 * Send a JSON error response.
 */
function sendError(
    res: ServerResponse,
    statusCode: number,
    message: string,
    exportNames?: string[],
): void {
    const body = {
        success: false,
        error: message,
        ...(exportNames && { exports: exportNames }),
    } satisfies ExecuteActionResponse;
    sendJson(res, statusCode, body);
}

/**
 * Send a JSON success response.
 */
function sendSuccess(res: ServerResponse, result: { data: unknown }): void {
    const body = { success: true, result } satisfies ExecuteActionResponse;
    sendJson(res, 200, body);
}

/**
 * Runs `run` only once auth is configured, matching production's auth-before-execution
 * ordering — checked upfront, not lazily inside a $.Actions call, so a function that never
 * calls $.Actions isn't a loophole. A local presence check only, adding no latency.
 */
function guardAuthenticated(
    res: ServerResponse,
    doAuthenticatedRequest: DoAuthenticatedRequest | undefined,
    run: (doAuthenticatedRequest: DoAuthenticatedRequest) => Promise<void>,
): void {
    if (!doAuthenticatedRequest) {
        sendError(res, 400, `Auth credentials not configured. ${AUTH_GUIDANCE}`);
        return;
    }
    run(doAuthenticatedRequest).catch(() => sendError(res, 500, 'Unexpected error'));
}

/** Shared catch-block shape for every handler below: an `HttpError` carries its own status code, anything else is a 500. `label` is omitted for handlers with no `log` in scope. */
function handleHttpError(res: ServerResponse, error: unknown, log?: Logger, label?: string): void {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    const message =
        error instanceof FunctionThrewError
            ? `Execution failed: ${error.detail}`
            : error instanceof Error
              ? error.message
              : 'Internal server error';
    if (log && label) {
        log.debug(`Error handling ${label}: ${message}`);
    }
    sendError(
        res,
        statusCode,
        message,
        error instanceof ExportNotFoundError ? error.exportNames : undefined,
    );
}

class HttpError extends Error {
    constructor(
        public statusCode: number,
        message: string,
    ) {
        super(message);
    }
}

class ExportNotFoundError extends HttpError {
    constructor(
        statusCode: number,
        message: string,
        readonly exportNames: string[],
    ) {
        super(statusCode, message);
    }
}

class OversizedBundleError extends HttpError {
    constructor(
        message: string,
        readonly displayName: string,
    ) {
        super(413, message);
    }
}

/**
 * Split out from `validateAndBundle` so `handleExecuteAction`'s no-bundling local path can
 * reuse the same parse-and-lookup step without pulling in a bundle.
 */
async function parseAndLookupFunction(
    req: IncomingMessage,
    findFunction: FindFunction,
): Promise<{ func: BackendFunction; args: unknown[] }> {
    const request = await parseRequestBody(req);
    const func = await findFunction(request);
    return { func, args: request.args ?? [] };
}

/**
 * Shared by `handleDebugBundle` and `handleExecuteActionViaCloud` — the two handlers that
 * still need a bundle; `handleExecuteAction`'s no-bundling path calls `parseAndLookupFunction`
 * directly instead.
 */
async function validateAndBundle(
    req: IncomingMessage,
    findFunction: FindFunction,
    bundle: BundleFn,
): Promise<{ func: BuiltBackendFunction; code: string; args: unknown[] }> {
    const { func, args } = await parseAndLookupFunction(req, findFunction);
    const bundled = await bundle(func);
    return { ...bundled, args };
}

function acceptsJson(req: IncomingMessage): boolean {
    const accept = req.headers.accept ?? '';
    return accept.split(',').some((mediaRange) => {
        const [mediaType, ...parameters] = mediaRange.split(';');
        const isRefused = parameters.some((parameter) =>
            /^\s*q\s*=\s*0(\.0*)?\s*$/i.test(parameter),
        );
        return mediaType.trim().toLowerCase() === 'application/json' && !isRefused;
    });
}

/**
 * Handle POST /__dd/debugBundle — returns the bundled script, as plain text by default or as
 * `DebugBundleResponse` JSON when the Accept header lists `application/json` without q=0.
 */
async function handleDebugBundle(
    req: IncomingMessage,
    res: ServerResponse,
    findFunction: FindFunction,
    bundle: BundleFn,
): Promise<void> {
    try {
        const { func, code } = await validateAndBundle(req, findFunction, bundle);

        if (acceptsJson(req)) {
            const body: DebugBundleResponse = {
                code,
                allowedConnectionIds: func.allowedConnectionIds,
                ...toConnectionLabelFields(func.connectionLabels),
            };
            sendJson(res, 200, body);
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end(code);
    } catch (error: unknown) {
        handleHttpError(res, error);
    }
}

/**
 * Handles POST /__dd/executeAction — runs a backend function's real file with no bundling, in its
 * own child process (see local-execution-process.ts). Auth is checked upfront by the caller in
 * `createDevServerMiddleware`, matching production's auth-before-execution ordering.
 */
async function handleExecuteAction(
    req: IncomingMessage,
    res: ServerResponse,
    findFunction: FindFunction,
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    getConnections: (entryId: string) => Promise<ExtractedConnections>,
    log: Logger,
    executeLocally: LocalExecutor | undefined,
    shareRuntimeContext: (key: string, run: () => Promise<unknown>) => Promise<unknown>,
): Promise<void> {
    try {
        if (!executeLocally) {
            throw new Error('Local execution is not set up on this dev server.');
        }
        const { func, args } = await parseAndLookupFunction(req, findFunction);
        const displayName = formatRef(func);

        log.debug(`Executing action locally: ${displayName} with args`);

        const executeAction = makeExecuteActionRemotely(
            queryMeta,
            auth,
            doAuthenticatedRequest,
            longPolling,
            log,
        );
        const getRuntimeContextRemotely = makeGetRuntimeContextRemotely(
            queryMeta,
            auth,
            doAuthenticatedRequest,
            longPolling,
            log,
        );
        // Keyed by labels, since the server resolves only the labels a query lists.
        const getRuntimeContext: GetRuntimeContext = (labelFields) => {
            const key = JSON.stringify(labelFields);
            return shareRuntimeContext(key, () => getRuntimeContextRemotely(labelFields));
        };
        const result = await executeLocally({
            func,
            args,
            executeAction,
            getRuntimeContext,
            getConnections,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            longPolling,
        });

        sendSuccess(res, result);
    } catch (error: unknown) {
        handleHttpError(res, error, log, 'executeAction');
    }
}

/** Handle POST /__dd/executeActionViaCloud: bundle and execute via the production round trip. */
async function handleExecuteActionViaCloud(
    req: IncomingMessage,
    res: ServerResponse,
    findFunction: FindFunction,
    bundle: BundleFn,
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest,
    longPolling: LongPollingConfig,
    log: Logger,
    oversizedFunctionsWarned: Set<string>,
): Promise<void> {
    try {
        const { func, code, args } = await validateAndBundle(req, findFunction, bundle);
        const displayName = formatRef(func);

        log.debug(`Executing action via cloud: ${displayName} with args`);

        const result = await executeScriptViaDatadog(
            code,
            func,
            args,
            queryMeta,
            auth,
            doAuthenticatedRequest,
            longPolling,
            log,
        );

        sendSuccess(res, result);
    } catch (error: unknown) {
        if (
            error instanceof OversizedBundleError &&
            !oversizedFunctionsWarned.has(error.displayName)
        ) {
            oversizedFunctionsWarned.add(error.displayName);
            log.warn(error.message);
        }
        // Labeled by the actual URL hit, not a fixed name, since dev-verify mode also reaches this via /__dd/executeAction.
        handleHttpError(res, error, log, req.url ?? 'executeActionViaCloud');
    }
}

/** Shared by both routes that reach the cloud round trip, so a fix to auth-checking or error handling can't drift between them. */
function routeToCloudHandler(
    req: IncomingMessage,
    res: ServerResponse,
    findFunction: FindFunction,
    bundle: BundleFn,
    queryMeta: QueryMeta,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest | undefined,
    longPolling: LongPollingConfig,
    log: Logger,
    oversizedFunctionsWarned: Set<string>,
): void {
    guardAuthenticated(res, doAuthenticatedRequest, (authedRequest) =>
        handleExecuteActionViaCloud(
            req,
            res,
            findFunction,
            bundle,
            queryMeta,
            auth,
            authedRequest,
            longPolling,
            log,
            oversizedFunctionsWarned,
        ),
    );
}

/**
 * Build a lookup map from encoded query names to BackendFunction objects.
 */
function buildFunctionMap(backendFunctions: BackendFunction[]): Map<string, BackendFunction> {
    return new Map(backendFunctions.map((f) => [encodeQueryName(f), f]));
}

const toPosixPath = (filePath: string) => filePath.replace(/\\/g, '/');

function isInside(root: string, target: string): boolean {
    const relativePath = path.relative(root, target);
    return !(
        relativePath === '..' ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
    );
}

/**
 * Finds a function by its file and export name. `loadBackendFile` runs the file through the same
 * transform a frontend import does, which registers its exports, so the file needs no importer.
 */
async function findFunctionByFile(
    request: RequestBody,
    projectRoot: string,
    getBackendFunctions: () => BackendFunction[],
    loadBackendFile: ((absolutePath: string) => Promise<void>) | undefined,
): Promise<BackendFunction> {
    const { file, exportName } = request;
    if (
        !file ||
        typeof file !== 'string' ||
        (exportName !== undefined && (!exportName || typeof exportName !== 'string'))
    ) {
        throw new HttpError(400, 'Missing or invalid file or exportName');
    }
    const absolutePath = path.resolve(projectRoot, file);
    // `datadog-apps run` sends an absolute path; show it relative to the project.
    const shown = toPosixPath(path.relative(projectRoot, absolutePath));
    const notInProject = new HttpError(
        400,
        `"${shown}" is not a .backend.ts, .tsx, .js or .jsx file inside the project.`,
    );
    if (!isInside(projectRoot, absolutePath) || !BACKEND_FILE_RE.test(absolutePath)) {
        throw notInProject;
    }
    if (!loadBackendFile) {
        throw new HttpError(404, 'This dev server cannot run a backend function by file.');
    }
    let realFilePath: string;
    try {
        realFilePath = await realpath(absolutePath);
    } catch {
        throw new HttpError(404, `File "${shown}" not found`);
    }
    // A symlink inside the project can point outside it.
    if (!isInside(await realpath(projectRoot), realFilePath)) {
        throw notInProject;
    }
    await loadBackendFile(absolutePath);
    const inFile = (filePath: string) =>
        getBackendFunctions().filter((f) => toPosixPath(f.absolutePath) === toPosixPath(filePath));
    // Vite registers a file under its real path, unless `resolve.preserveSymlinks` is on.
    let functions = inFile(absolutePath);
    if (functions.length === 0) {
        functions = inFile(realFilePath);
    }
    const exportNames = functions.map((f) => f.name);
    if (functions.length === 0) {
        throw new HttpError(404, `"${shown}" exports no backend functions`);
    }
    if (exportName === undefined) {
        if (functions.length === 1) {
            return functions[0];
        }
        throw new ExportNotFoundError(
            400,
            `"${shown}" exports several backend functions (${exportNames.join(', ')}). Name one, as file#export.`,
            exportNames,
        );
    }
    const func = functions.find((f) => f.name === exportName);
    if (!func) {
        throw new ExportNotFoundError(
            404,
            `"${shown}" has no exported backend function "${exportName}". Its exports: ${exportNames.join(', ')}.`,
            exportNames,
        );
    }
    return func;
}

/**
 * Connect-compatible middleware intercepting backend function requests for the Vite dev server.
 * The lookup map rebuilds on each request via `getBackendFunctions()` so renamed/removed
 * functions are reflected without restarting the server.
 */
export function createDevServerMiddleware(
    viteBuild: typeof build,
    getBackendFunctions: () => BackendFunction[],
    getConnections: (entryId: string) => Promise<ExtractedConnections>,
    auth: AuthConfig,
    doAuthenticatedRequest: DoAuthenticatedRequest | undefined,
    longPolling: LongPollingConfig,
    projectRoot: string,
    log: Logger,
    runStaticChecks: RunBackendStaticChecks,
    mode: string,
    isHostAllowed: HostCheck,
    serverConditions: readonly string[],
    app: AppIdentity,
    connectionEnvId: string | undefined,
    executeLocally?: LocalExecutor,
    configuredAllowedConnectionIds: string[] | (() => string[]) = [],
    loadBackendFile?: (absolutePath: string) => Promise<void>,
): (req: IncomingMessage, res: ServerResponse, next: () => void) => void {
    const resolveConfiguredAllowedConnectionIds = (): string[] => {
        if (typeof configuredAllowedConnectionIds === 'function') {
            return configuredAllowedConnectionIds();
        }
        return configuredAllowedConnectionIds;
    };
    const bundle = (func: BackendFunction) => {
        const connectionIds = resolveConfiguredAllowedConnectionIds();
        return bundleBackendFunction(
            viteBuild,
            serverConditions,
            func,
            projectRoot,
            connectionIds,
            log,
            runStaticChecks,
        );
    };
    const isDevVerifyMode = mode === DEV_VERIFY_MODE;
    const queryMeta = getQueryMeta(app, mode, connectionEnvId);
    const oversizedFunctionsWarned = new Set<string>();

    const initialFunctions = getBackendFunctions();
    if (initialFunctions.length > 0) {
        log.info(
            `Dev server middleware active for ${initialFunctions.length} backend function(s): ${initialFunctions.map((f) => f.name).join(', ')}`,
        );
    }

    const runViaCloud: RouteHandler = (req, res, findFunction) =>
        routeToCloudHandler(
            req,
            res,
            findFunction,
            bundle,
            queryMeta,
            auth,
            doAuthenticatedRequest,
            longPolling,
            log,
            oversizedFunctionsWarned,
        );
    // One query for a burst of parallel calls, so they don't each count against production's limit.
    const shareRuntimeContext = shareInFlight<unknown>();
    const runLocally: RouteHandler = (req, res, findFunction) =>
        guardAuthenticated(res, doAuthenticatedRequest, (authedRequest) =>
            handleExecuteAction(
                req,
                res,
                findFunction,
                queryMeta,
                auth,
                authedRequest,
                longPolling,
                getConnections,
                log,
                executeLocally,
                shareRuntimeContext,
            ),
        );
    const routeHandlers: Record<DevServerRoute, RouteHandler> = {
        [DEBUG_BUNDLE_ROUTE]: (req, res, findFunction) => {
            handleDebugBundle(req, res, findFunction, bundle).catch(() => {
                sendError(res, 500, 'Unexpected error');
            });
        },
        // The client always POSTs to /__dd/executeAction regardless of mode, so dev-verify is routed to the cloud server-side instead.
        [EXECUTE_ACTION_ROUTE]: isDevVerifyMode ? runViaCloud : runLocally,
        [EXECUTE_ACTION_VIA_CLOUD_ROUTE]: runViaCloud,
    };

    const findFunction: FindFunction = async (request) => {
        if (request.file !== undefined) {
            return findFunctionByFile(request, projectRoot, getBackendFunctions, loadBackendFile);
        }
        const { functionName } = request;
        if (!functionName || typeof functionName !== 'string') {
            throw new HttpError(400, 'Missing or invalid functionName');
        }
        const func = buildFunctionMap(getBackendFunctions()).get(functionName);
        if (!func) {
            throw new HttpError(404, `Backend function "${functionName}" not found`);
        }
        return func;
    };

    const warnedRejections = new Set<string>();
    let hasLoggedWarningCap = false;
    const logRejection = (rejectionMessage: string): void => {
        if (warnedRejections.has(rejectionMessage)) {
            log.debug(rejectionMessage);
            return;
        }
        if (warnedRejections.size < MAX_WARNED_REJECTIONS) {
            warnedRejections.add(rejectionMessage);
            log.warn(rejectionMessage);
            return;
        }
        if (!hasLoggedWarningCap) {
            hasLoggedWarningCap = true;
            log.warn(`${rejectionMessage} ${REJECTION_WARNINGS_CAPPED_MESSAGE}`);
            return;
        }
        log.debug(rejectionMessage);
    };

    return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const { url } = req;
        if (req.method !== 'POST' || !isDevServerRoute(url)) {
            next();
            return;
        }

        const rejection = checkDevServerRequest(req.headers, isHostAllowed);
        if (rejection) {
            logRejection(`Rejected POST ${url}: ${rejection.message}`);
            sendError(res, rejection.statusCode, rejection.message);
            return;
        }

        routeHandlers[url](req, res, findFunction);
    };
}

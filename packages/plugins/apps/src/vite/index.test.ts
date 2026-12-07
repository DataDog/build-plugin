// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { SELF_SERVED_APP_TYPE } from '@dd/apps-plugin/vite/dev-server-csp';
import type { HostCheckConfig } from '@dd/apps-plugin/vite/dev-server-request-guard';
import {
    APPS_DEV_CLIENT_PATH,
    DEV_CLIENT_MODULE_ID,
    DEV_CLIENT_RESOLVED_ID,
    DEV_CLIENT_RESOLVED_RE,
    DEV_CLIENT_SRC,
    getVitePlugin,
    localNodeWarning,
    MIN_LOCAL_NODE_MAJOR,
    SSR_WARMUP_SETTING,
} from '@dd/apps-plugin/vite/index';
import type { ViteBundler } from '@dd/apps-plugin/vite/index';
import { localExecutionResolutionContext } from '@dd/apps-plugin/vite/local-execution';
import * as fsHelpers from '@dd/core/helpers/fs';
import type { Env } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import { clearDatadogEnv } from '@dd/tests/_jest/helpers/datadogEnv';
import {
    createMockRequest,
    createMockResponse,
    getContextMock,
    getRepositoryDataMock,
    mockLogFn,
} from '@dd/tests/_jest/helpers/mocks';
import { emitModuleParsed } from '@dd/tests/_jest/helpers/moduleParsed';
import type { IncomingMessage, ServerResponse } from 'http';
import nock from 'nock';
import path from 'path';
import { parseAst } from 'rollup/parseAst';
import type { PluginContext } from 'rollup';
import { createUnplugin } from 'unplugin';
import {
    createServer,
    resolveConfig,
    version as installedViteVersion,
    type ConfigEnv,
    type EnvironmentOptions,
    type Plugin as VitePlugin,
    type UserConfig,
    type ViteDevServer,
} from 'vite';

import * as appIdentity from '../app-identity';
import * as auth from '../auth';
import * as appConfigResolver from '../backend/app-config-resolver';
import * as extractConnections from '../backend/ast-parsing/extract-connection-ids-from-module-graph';
import { encodeQueryName } from '../backend/encodeQueryName';
import type { BackendFunction } from '../backend/types';
import {
    BACKEND_FILE_WITH_QUERY_RE,
    DEV_VERIFY_MODE,
    LOCAL_EXECUTION_LOAD_SUFFIX,
    NODE_BACKEND_RUNTIME,
    NODE_BACKEND_RUNTIME_NODE_MAJOR,
} from '../constants';

import * as buildPackage from './build-package';
import * as connectionLabelsHelper from './connection-labels-helper';
import * as devServerModuleGraph from './dev-server-module-graph';
import * as devServer from './dev-server';
import * as localExecutionProcess from './local-execution-process';
import * as viteParseAst from './vite-parse-ast';
import { MIN_VITE_VERSION, unsupportedViteMessage } from './vite-version';

type TransformHandler = (code: string, id: string, transformOptions?: { ssr?: boolean }) => unknown;

const NODE_WITHOUT_WEBSOCKET = `${MIN_LOCAL_NODE_MAJOR - 1}.7.3`;

// Narrows `plugin.transform` to the object-hook form via a runtime check, since tests need to access both `handler` and `filter` without an `as` cast.
function getTransformObject(plugin: ReturnType<typeof getVitePlugin>) {
    const { transform } = plugin ?? {};
    if (
        typeof transform !== 'object' ||
        transform === null ||
        typeof transform.handler !== 'function'
    ) {
        throw new Error(
            'Expected plugin.transform to be the object-hook form with a handler function',
        );
    }
    return transform;
}

// Wraps `handler` in `Reflect.apply` to match `TransformHandler` without casting its wider real signature.
function getTransformHandler(plugin: ReturnType<typeof getVitePlugin>): TransformHandler {
    const { handler } = getTransformObject(plugin);
    return function callTransformHandler(
        this: unknown,
        code: string,
        id: string,
        transformOptions?: { ssr?: boolean },
    ): unknown {
        return Reflect.apply(handler, this, [code, id, transformOptions]);
    };
}

/** Extracts `.code` from a transform hook's result if it's the object form — avoids an `as` cast on the otherwise-broad Rollup `TransformResult` union, since these tests only ever care about the code string. */
function extractTransformedCode(result: unknown): string | undefined {
    return typeof result === 'object' &&
        result !== null &&
        'code' in result &&
        typeof result.code === 'string'
        ? result.code
        : undefined;
}

type DevServerMiddleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

// The subset of Vite's real `ViteDevServer` this test's fake server object provides.
type FakeViteDevServer = {
    middlewares: { use: (fn: DevServerMiddleware) => void };
    ssrLoadModule: (id: string) => Promise<unknown>;
    close?: () => Promise<void>;
    config: { mode: string; appType?: string } & HostCheckConfig;
    environments?: {
        ssr: { hot: { handleInvoke: () => Promise<unknown> }; config: { dev: object } };
    };
};

function fakeServerConfig(mode: string): FakeViteDevServer['config'] {
    return { server: { allowedHosts: [] }, preview: {}, mode };
}

// Narrows `plugin.configureServer` to its plain-function hook form via a runtime check, then wraps
// it in a signature scoped to the fake server this test passes, since the real hook's `ViteDevServer`
// parameter is far wider than what these tests construct — mirrors `getTransformHandler` above.
function getConfigureServer(
    plugin: ReturnType<typeof getVitePlugin>,
): (server: FakeViteDevServer) => void {
    const { configureServer } = plugin ?? {};
    if (typeof configureServer !== 'function') {
        throw new Error('Expected plugin.configureServer to be the plain function-hook form');
    }
    return function callConfigureServer(server: FakeViteDevServer): void {
        const ssr = { hot: { handleInvoke: async () => ({}) }, config: { dev: {} } };
        const fullServer = { close: async () => {}, environments: { ssr }, ...server };
        Reflect.apply(configureServer, undefined, [fullServer]);
    };
}

// Narrows `plugin.transformIndexHtml` to its object-hook form, which must run before Vite rewrites
// script srcs for the configured `base`.
function getTransformIndexHtml(
    plugin: ReturnType<typeof getVitePlugin>,
): (ctx: { server?: object }) => unknown {
    const { transformIndexHtml } = plugin ?? {};
    if (
        typeof transformIndexHtml !== 'object' ||
        transformIndexHtml === null ||
        !('handler' in transformIndexHtml) ||
        typeof transformIndexHtml.handler !== 'function' ||
        !('order' in transformIndexHtml) ||
        transformIndexHtml.order !== 'pre'
    ) {
        throw new Error("Expected plugin.transformIndexHtml to be an object hook with order 'pre'");
    }
    const { handler } = transformIndexHtml;
    return function callTransformIndexHtml(ctx: { server?: object }): unknown {
        return Reflect.apply(handler, undefined, ['<html></html>', ctx]);
    };
}

// Narrows `plugin.load` to its object-hook form, whose filter includes the dev client module.
function getLoad(
    plugin: ReturnType<typeof getVitePlugin>,
    pluginContext: object,
): (id: string) => Promise<unknown> {
    const { load } = plugin ?? {};
    if (
        typeof load !== 'object' ||
        load === null ||
        !('handler' in load) ||
        typeof load.handler !== 'function' ||
        !('filter' in load)
    ) {
        throw new Error('Expected plugin.load to be a filtered object hook');
    }
    const { handler } = load;
    return async function callLoad(id: string): Promise<unknown> {
        return Reflect.apply(handler, pluginContext, [id]);
    };
}

function isDevServerMiddleware(value: unknown): value is DevServerMiddleware {
    return typeof value === 'function';
}

type ConfigHookResult = {
    ssr: { noExternal: string[] };
};
type ConfigEnvironmentCall = (
    name: string,
    options: EnvironmentOptions,
    env: ConfigEnv,
) => EnvironmentOptions | undefined;

const DEV_SERVER_ENV: ConfigEnv = { command: 'serve', mode: 'development', isPreview: false };

// Narrows `plugin.config` to its handler via a runtime check, avoiding an `as` cast on its return
// value — mirrors `getConfigureServer` above.
function getConfigHandler(
    plugin: ReturnType<typeof getVitePlugin>,
): (userConfig?: UserConfig) => ConfigHookResult {
    const { config } = plugin ?? {};
    const handler = typeof config === 'object' && config !== null ? config.handler : config;
    if (typeof handler !== 'function') {
        throw new Error('Expected plugin.config to have a function handler');
    }
    return function callConfig(userConfig = {}): ConfigHookResult {
        // Rooted where no packages are installed, so dependency discovery finds nothing.
        const result: unknown = Reflect.apply(handler, undefined, [
            { root: '/build', ...userConfig },
            DEV_SERVER_ENV,
        ]);
        if (!isConfigHookResult(result)) {
            throw new Error('Expected plugin.config to return a config object');
        }
        return result;
    };
}

function isConfigHookResult(value: unknown): value is ConfigHookResult {
    return typeof value === 'object' && value !== null && 'ssr' in value;
}

function getConfigEnvironmentHandler(
    plugin: ReturnType<typeof getVitePlugin>,
): ConfigEnvironmentCall {
    const { configEnvironment } = plugin ?? {};
    if (typeof configEnvironment !== 'function') {
        throw new Error('Expected plugin.configEnvironment to be the plain function-hook form');
    }
    return function callConfigEnvironment(name, options, env) {
        return Reflect.apply(configEnvironment, undefined, [name, options, env]);
    };
}

const functions: BackendFunction[] = [
    {
        relativePath: 'src/backend/myHandler',
        name: 'myHandler',
        absolutePath: '/src/backend/myHandler.backend.ts',
        allowedConnectionIds: [],
    },
    {
        relativePath: 'src/backend/otherFunc',
        name: 'otherFunc',
        absolutePath: '/src/backend/otherFunc.backend.ts',
        allowedConnectionIds: [],
    },
];

const bundleName1 = encodeQueryName(functions[0]);
const bundleName2 = encodeQueryName(functions[1]);

/** Narrows a Vite plugin's `resolveId` hook to its full-object form (`{ handler, ... }`) so tests can call it directly. */
function getResolveIdHandler(plugin: ReturnType<typeof getVitePlugin>): Function {
    const resolveId = plugin?.resolveId;
    if (
        typeof resolveId !== 'object' ||
        resolveId === null ||
        !('handler' in resolveId) ||
        typeof resolveId.handler !== 'function'
    ) {
        throw new Error('Expected plugin.resolveId to be an object with a handler function.');
    }
    return resolveId.handler;
}

const mockViteBuild = jest.fn();
const mockVite = {
    build: mockViteBuild,
    defaultServerConditions: [],
    transformWithEsbuild: jest.fn(),
} as unknown as ViteBundler;
const mockInject = jest.fn();

function mockBuildResult() {
    return {
        output: [
            { type: 'chunk', isEntry: true, name: bundleName1, fileName: `${bundleName1}.js` },
            { type: 'chunk', isEntry: true, name: bundleName2, fileName: `${bundleName2}.js` },
        ],
    };
}

function mockBuildWithParsedBackend() {
    mockViteBuild.mockImplementation(async (config) => {
        await emitModuleParsed(
            config,
            '/build/src/backend/myHandler.backend.ts',
            `
                export function myHandler() {}
                export function otherFunc() {}
            `,
        );
        return mockBuildResult();
    });
}

const DD_API_ORIGIN = 'https://api.datadoghq.com';

const defaultOptions = {
    bundler: mockVite,
    context: getContextMock({
        buildRoot: '/build',
        bundler: {
            name: 'vite',
            version: 'FAKE_VERSION',
            outDir: '/build/dist',
        },
        git: getRepositoryDataMock({ remote: 'git@github.com:org/repo.git' }),
        inject: mockInject,
        version: 'FAKE_VERSION',
    }),
    options: {
        enable: true,
        include: [],
        tags: [],
        longPolling: {
            maxRetries: 10,
            timeoutMs: 40000,
            jitter: true,
            exponentialBackoff: true,
        },
    },
};

describe('Backend Functions - getVitePlugin', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        mockBuildWithParsedBackend();
        jest.spyOn(buildPackage, 'buildAppPackage').mockResolvedValue(undefined);
    });

    afterEach(() => {
        nock.cleanAll();
    });

    const runtimeMajor = `"${NODE_BACKEND_RUNTIME_NODE_MAJOR}"`;
    const nodeVersionCases = [
        { version: `${MIN_LOCAL_NODE_MAJOR - 2}.19.4`, warns: true, mentions: ['WebSocket'] },
        { version: NODE_WITHOUT_WEBSOCKET, warns: true, mentions: ['WebSocket'] },
        { version: `${MIN_LOCAL_NODE_MAJOR}.0.0`, warns: true, mentions: [runtimeMajor] },
        {
            version: `${NODE_BACKEND_RUNTIME_NODE_MAJOR - 1}.0.0`,
            warns: true,
            mentions: [runtimeMajor],
        },
        { version: `${NODE_BACKEND_RUNTIME_NODE_MAJOR}.0.0`, warns: false, mentions: [] },
        { version: `${NODE_BACKEND_RUNTIME_NODE_MAJOR}.13.1`, warns: false, mentions: [] },
        {
            version: `${NODE_BACKEND_RUNTIME_NODE_MAJOR + 1}.0.0`,
            warns: true,
            mentions: [runtimeMajor],
        },
    ];
    test.each(nodeVersionCases)(
        'Should warn about local Node $version (warns: $warns)',
        ({ version, warns, mentions }) => {
            const warning = localNodeWarning(version);

            expect(warning !== undefined).toBe(warns);
            for (const expected of [...mentions, ...(warns ? [version] : [])]) {
                expect(warning).toContain(expected);
            }
        },
    );

    test('Should load the dev client as a module on pages the dev server serves', () => {
        const plugin = getVitePlugin(defaultOptions);
        const transformIndexHtml = getTransformIndexHtml(plugin);

        const tags = transformIndexHtml({ server: {} });

        expect(tags).toEqual([
            {
                tag: 'script',
                attrs: { type: 'module', src: DEV_CLIENT_SRC },
                injectTo: 'head-prepend',
            },
        ]);
    });

    test('Should not load the dev client in a production build', () => {
        const plugin = getVitePlugin(defaultOptions);
        const transformIndexHtml = getTransformIndexHtml(plugin);

        const tags = transformIndexHtml({});

        expect(tags).toEqual([]);
    });

    const serveFakeDevServer = (plugin: ReturnType<typeof getVitePlugin>) => {
        const configureServer = getConfigureServer(plugin);
        configureServer({
            middlewares: { use: jest.fn() },
            ssrLoadModule: jest.fn(),
            config: fakeServerConfig('development'),
        });
    };

    const devClientResolutions = [
        {
            description: 'resolve in the browser graph of a dev server',
            serve: true,
            ssr: false,
            expected: DEV_CLIENT_RESOLVED_ID,
        },
        { description: 'not resolve in the SSR graph', serve: true, ssr: true, expected: null },
        {
            description: 'not resolve outside a dev server',
            serve: false,
            ssr: false,
            expected: null,
        },
    ];

    test.each(devClientResolutions)(
        'Should $description for the dev client module',
        async ({ serve, ssr, expected }) => {
            const plugin = getVitePlugin(defaultOptions);
            if (serve) {
                serveFakeDevServer(plugin);
            }
            const resolveIdHandler = getResolveIdHandler(plugin);

            const resolved = await resolveIdHandler.call({}, DEV_CLIENT_MODULE_ID, undefined, {
                ssr,
            });

            expect(resolved).toBe(expected);
        },
    );

    test('Should include the dev client module id in the load hook filter', () => {
        const plugin = getVitePlugin(defaultOptions);
        const load = plugin?.load;
        const filter =
            typeof load === 'object' && load !== null && 'filter' in load ? load.filter : undefined;
        const matchesResolvedId = DEV_CLIENT_RESOLVED_RE.test(DEV_CLIENT_RESOLVED_ID);

        expect(filter).toEqual({
            id: { include: expect.arrayContaining([DEV_CLIENT_RESOLVED_RE]) },
        });
        expect(matchesResolvedId).toBe(true);
    });

    test('Should build the load filter from the resolved dev client id', () => {
        const expectedSource = `^${DEV_CLIENT_RESOLVED_ID}$`;
        const matchesPrefixed = DEV_CLIENT_RESOLVED_RE.test(`x${DEV_CLIENT_RESOLVED_ID}`);
        const matchesSuffixed = DEV_CLIENT_RESOLVED_RE.test(`${DEV_CLIENT_RESOLVED_ID}x`);

        expect(DEV_CLIENT_RESOLVED_RE.source).toBe(expectedSource);
        expect(matchesPrefixed).toBe(false);
        expect(matchesSuffixed).toBe(false);
    });

    test('Should serve the built dev client as that module', async () => {
        const readFile = jest
            .spyOn(fsHelpers, 'readFile')
            .mockResolvedValue('globalThis.devClientLoaded = true;');
        const plugin = getVitePlugin(defaultOptions);
        serveFakeDevServer(plugin);
        const load = getLoad(plugin, {});

        const code = await load(DEV_CLIENT_RESOLVED_ID);
        const otherModule = await load('/src/main.ts');
        const unresolvedId = await load(DEV_CLIENT_MODULE_ID);

        expect(code).toBe('globalThis.devClientLoaded = true;');
        expect(readFile).toHaveBeenCalledWith(APPS_DEV_CLIENT_PATH);
        expect(otherModule).toBeNull();
        expect(unresolvedId).toBeNull();
    });

    test('Should fail the dev client module with its cause when the built file is missing', async () => {
        const missingFile = new Error('ENOENT: no such file or directory');
        jest.spyOn(fsHelpers, 'readFile').mockRejectedValue(missingFile);
        const plugin = getVitePlugin(defaultOptions);
        serveFakeDevServer(plugin);
        const load = getLoad(plugin, {});

        const loading = load(DEV_CLIENT_RESOLVED_ID);

        await expect(loading).rejects.toThrow('ENOENT');
    });

    test('Should return a vite plugin object with closeBundle', () => {
        const plugin = getVitePlugin(defaultOptions);
        expect(plugin).toBeDefined();
        expect(plugin!.transform).toEqual(expect.any(Object));
        expect(plugin!.closeBundle).toEqual(expect.any(Function));
    });

    test('Should build backend functions and then package in closeBundle', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const handler = getTransformHandler(plugin);

        await handler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            `
                export function myHandler() {}
                export function otherFunc() {}
            `,
            '/build/src/backend/myHandler.backend.ts',
        );

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (plugin as any).closeBundle();

        expect(mockViteBuild).toHaveBeenCalledTimes(2);
        expect(buildPackage.buildAppPackage).toHaveBeenCalledWith(
            expect.objectContaining({
                backendOutputs: expect.any(Map),
                backendFunctions: expect.any(Array),
            }),
        );
    });

    test('skips packaging in closeBundle after a dev server session started', async () => {
        const plugin = getVitePlugin(defaultOptions);
        if (!plugin || Array.isArray(plugin)) {
            throw new Error('Expected getVitePlugin to return a single Vite plugin');
        }
        if (
            typeof plugin.closeBundle !== 'function' ||
            typeof plugin.configureServer !== 'function'
        ) {
            throw new Error('Expected closeBundle and configureServer hooks on the plugin');
        }

        // Only middleware registration is exercised here; a full ViteDevServer
        // is not needed, so cast a minimal stand-in at this library boundary.
        const server = {
            middlewares: { use: jest.fn() },
            ssrLoadModule: jest.fn(),
            config: fakeServerConfig('development'),
            environments: { ssr: { hot: { handleInvoke: jest.fn() }, config: { dev: {} } } },
            close: jest.fn(),
        } as unknown as ViteDevServer;
        // The hooks are typed with Rollup's `this: PluginContext`, but the
        // plugin closures never read `this`, so a stand-in satisfies the call.
        const thisArg = {} as unknown as PluginContext;

        // Vite calls closeBundle when a dev server's plugin container closes;
        // starting the dev server must prevent that from packaging.
        plugin.configureServer(server);
        await plugin.closeBundle.call(thisArg);

        expect(mockViteBuild).not.toHaveBeenCalled();
        expect(buildPackage.buildAppPackage).not.toHaveBeenCalled();
    });

    // Regression test: this warning previously lived in createDevServerMiddleware itself: moved
    // here since configureServer is where auth is actually resolved (or fails to be).
    test('Should warn that both executeAction endpoints will be unavailable when no auth is configured', () => {
        const plugin = getVitePlugin(defaultOptions);
        if (!plugin || Array.isArray(plugin)) {
            throw new Error('Expected getVitePlugin to return a single Vite plugin');
        }
        if (typeof plugin.configureServer !== 'function') {
            throw new Error('Expected a configureServer hook on the plugin');
        }

        const server = {
            middlewares: { use: jest.fn() },
            ssrLoadModule: jest.fn(),
            config: fakeServerConfig('development'),
            environments: { ssr: { hot: { handleInvoke: jest.fn() }, config: { dev: {} } } },
            close: jest.fn(),
        } as unknown as ViteDevServer;

        plugin.configureServer(server);

        expect(mockLogFn).toHaveBeenCalledWith(
            expect.stringContaining(
                'Both the /__dd/executeAction and /__dd/executeActionViaCloud endpoints will be unavailable',
            ),
            'warn',
        );
    });

    // Regression: the negative case for the warning test above, previously covered by
    // dev-server.test.ts's own deleted 'startup auth warning' describe block.
    test('Should not warn about missing authentication when it is configured', () => {
        jest.spyOn(auth, 'getAuthenticatedRequest').mockReturnValue(jest.fn());
        const plugin = getVitePlugin(defaultOptions);
        if (!plugin || Array.isArray(plugin)) {
            throw new Error('Expected getVitePlugin to return a single Vite plugin');
        }
        if (typeof plugin.configureServer !== 'function') {
            throw new Error('Expected a configureServer hook on the plugin');
        }

        const server = {
            middlewares: { use: jest.fn() },
            ssrLoadModule: jest.fn(),
            config: fakeServerConfig('development'),
            environments: { ssr: { hot: { handleInvoke: jest.fn() }, config: { dev: {} } } },
            close: jest.fn(),
        } as unknown as ViteDevServer;

        plugin.configureServer(server);

        expect(mockLogFn).not.toHaveBeenCalledWith(
            expect.stringContaining('No authentication configured'),
            'warn',
        );
    });

    test('does not resolve authentication during production packaging', async () => {
        const authSpy = jest.spyOn(auth, 'getAuthenticatedRequest');
        const plugin = getVitePlugin(defaultOptions);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (plugin as any).closeBundle();

        expect(authSpy).not.toHaveBeenCalled();
    });

    const transformBackendFile = (
        code: string,
        plugin: ReturnType<typeof getVitePlugin> = getVitePlugin(defaultOptions),
    ) => {
        const handler = getTransformHandler(plugin);
        const resolveMock = jest.fn(async () => null);
        const loadMock = jest.fn(async () => null);
        const addWatchFileMock = jest.fn();
        return handler.call(
            {
                parse: parseAst,
                resolve: resolveMock,
                load: loadMock,
                addWatchFile: addWatchFileMock,
            },
            code,
            '/build/src/backend/myHandler.backend.ts',
        );
    };

    test('Should accept a backend file using fetch and a Node built-in module', async () => {
        const result = await transformBackendFile(`
            import os from 'node:os';
            export async function myHandler() {
                const response = await fetch('https://example.com');
                return { host: os.hostname(), status: response.status };
            }
        `);
        const transformedCode = extractTransformedCode(result);

        expect(transformedCode).toEqual(expect.stringContaining('executeBackendFunction'));
    });

    test('Should reject a backend file using Deno', () => {
        expect(() =>
            transformBackendFile('export function myHandler() { return Deno.cwd(); }'),
        ).toThrow(`"Deno" is not available in the ${NODE_BACKEND_RUNTIME}`);
    });

    test('Should warn about a process.env read once per plugin instance', async () => {
        const code = 'export function myHandler() { return process.env.STRIPE_KEY; }';
        const firstPlugin = getVitePlugin(defaultOptions);
        const secondPlugin = getVitePlugin(defaultOptions);

        await transformBackendFile(code, firstPlugin);
        await transformBackendFile(code, firstPlugin);
        await transformBackendFile(code, secondPlugin);

        const warnings = mockLogFn.mock.calls.filter(
            ([message, level]) => level === 'warn' && String(message).includes('process.env'),
        );
        expect(warnings).toHaveLength(2);
    });

    test('Should warn about a process.env read once across the transform and the backend builds', async () => {
        const code =
            'export function myHandler() { return process.env.STRIPE_KEY; } export function otherFunc() {}';
        mockViteBuild.mockImplementation(async (config) => {
            await emitModuleParsed(config, '/build/src/backend/myHandler.backend.ts', code);
            return mockBuildResult();
        });
        const plugin = getVitePlugin(defaultOptions);

        await transformBackendFile(code, plugin);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (plugin as any).closeBundle();

        expect(mockViteBuild).toHaveBeenCalledTimes(2);
        const warnings = mockLogFn.mock.calls.filter(
            ([message, level]) => level === 'warn' && String(message).includes('process.env'),
        );
        expect(warnings).toHaveLength(1);
    });

    // Regression test: without the suffix check, ssrLoadModule() would get the proxy stub instead of the real function body.
    test('Should skip proxy generation for a suffixed local-execution load made from SSR context, returning the real source untouched', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const handler = getTransformHandler(plugin);

        const realSource = 'export function myHandler() { return 42; }';
        const result = await handler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            realSource,
            `/build/src/backend/myHandler.backend.ts${LOCAL_EXECUTION_LOAD_SUFFIX}`,
            { ssr: true },
        );

        expect(result).toBeNull();
    });

    // Regression test: the suffix alone must not bypass proxy generation — a spoofed client-side import reusing it still gets the safe proxy stub, never the real backend module body.
    test('Should still generate the frontend RPC-proxy for a suffixed import made outside SSR context', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const transformHandler = getTransformHandler(plugin);

        const result = await transformHandler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            'export function myHandler() { return 42; }',
            `/build/src/backend/myHandler.backend.ts${LOCAL_EXECUTION_LOAD_SUFFIX}`,
        );

        expect(extractTransformedCode(result)).toEqual(
            expect.stringContaining('executeBackendFunction'),
        );
    });

    test('Should still generate the frontend RPC-proxy for a normal (unsuffixed) import of the same file', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const handler = getTransformHandler(plugin);

        const result = await handler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            'export function myHandler() { return 42; }',
            '/build/src/backend/myHandler.backend.ts',
        );

        expect(extractTransformedCode(result)).toEqual(
            expect.stringContaining('executeBackendFunction'),
        );
    });

    // Regression test: an unrecognized query string must still be caught by the transform filter, or Vite falls back to its default loader and leaks the real backend source.
    test('Transform filter should match a backend file carrying an unrecognized query string', () => {
        const plugin = getVitePlugin(defaultOptions);
        const { filter } = getTransformObject(plugin);
        const filterId = filter?.id;
        // This plugin always configures `filter.id` as `{ include: RegExp[] }` (see vite/index.ts) —
        // narrowed here rather than asserted, since Rollup's own StringFilter type also allows a bare
        // string/RegExp/array for other plugins' use.
        const includePatterns =
            typeof filterId === 'object' &&
            filterId !== null &&
            !Array.isArray(filterId) &&
            !(filterId instanceof RegExp)
                ? (Array.isArray(filterId.include)
                      ? filterId.include
                      : filterId.include
                        ? [filterId.include]
                        : []
                  ).filter((pattern): pattern is RegExp => pattern instanceof RegExp)
                : [];

        const idsThatMustMatch = [
            '/build/src/backend/myHandler.backend.ts',
            `/build/src/backend/myHandler.backend.ts${LOCAL_EXECUTION_LOAD_SUFFIX}`,
            '/build/src/backend/myHandler.backend.ts?x',
            `/build/src/backend/myHandler.backend.ts${LOCAL_EXECUTION_LOAD_SUFFIX}&x`,
        ];

        for (const id of idsThatMustMatch) {
            expect(includePatterns.some((pattern) => pattern.test(id))).toBe(true);
        }
    });

    // Regression test: an unrecognized query must still default to the safe proxy stub, not the real backend source.
    test('Should still generate the frontend RPC-proxy for an import with an unrecognized query string', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const transformHandler = getTransformHandler(plugin);

        const result = await transformHandler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            'export function myHandler() { return 42; }',
            '/build/src/backend/myHandler.backend.ts?x',
        );

        expect(extractTransformedCode(result)).toEqual(
            expect.stringContaining('executeBackendFunction'),
        );
    });

    // Regression test: a query-bearing id with zero exports must not clear a DIFFERENT,
    // already-registered import of the same file's real (unsuffixed) id — otherwise one
    // unrelated query-bearing import anywhere in the app permanently breaks the file's real
    // registration until an edit or server restart. Vite's own `?raw`/`?url`/`?worker` load hooks
    // all produce a default export, which is already rejected with a loud throw before this
    // branch is reached — this covers whatever else might legitimately produce zero exports
    // without throwing.
    test('Should not clear an already-registered function when a query-bearing import of the same file has zero exports', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const handler = getTransformHandler(plugin);

        // Real, unsuffixed import — registers myHandler normally.
        await handler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            'export function myHandler() { return 42; }',
            '/build/src/backend/myHandler.backend.ts',
        );

        // A query-bearing import of the same file with zero exports, not `export default` —
        // Vite's own `?raw`/`?url`/`?worker` hooks produce a default export, already rejected
        // elsewhere, so this covers whatever else could legitimately have no named exports.
        await handler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            '',
            '/build/src/backend/myHandler.backend.ts?some-other-query',
        );

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (plugin as any).closeBundle();

        // Still built once for myHandler — the ?raw import didn't clear its real registration.
        expect(mockViteBuild).toHaveBeenCalledTimes(1);
    });

    describe("transform handler's own id checks, beyond its hook filter", () => {
        const transformContext = {
            parse: parseAst,
            resolve: jest.fn(async () => null),
            load: jest.fn(async () => null),
            addWatchFile: jest.fn(),
        };
        const backendCode = 'export function backendFn() { return 1; }';
        const backendId = '/build/src/backend/myHandler.backend.ts';
        const vitePackageJsonPath = require.resolve('vite/package.json');
        const nodeModulesPackageDirectory = path.dirname(vitePackageJsonPath);

        type TransformCase = {
            description: string;
            id: string;
            expected: 'proxied' | 'untouched';
            code?: string;
            ssr?: boolean;
            buildRoot?: string;
            outDir?: string;
            cwd?: string;
        };

        const transformCases: TransformCase[] = [
            {
                description: 'a plain module with named exports',
                id: '/build/src/util.ts',
                code: 'export const helper = () => 1;\nexport function other() { return 2; }',
                expected: 'untouched',
            },
            {
                description: 'a module with a default export',
                id: '/build/src/App.tsx',
                code: 'export default function App() { return null; }',
                expected: 'untouched',
            },
            { description: 'a backend file', id: backendId, expected: 'proxied' },
            {
                description: 'a backend file with an ?import query',
                id: `${backendId}?import`,
                expected: 'proxied',
            },
            {
                description: 'a backend file with a #fragment',
                id: `${backendId}#fragment`,
                expected: 'proxied',
            },
            {
                description: 'a backend file with a query and a #fragment',
                id: `${backendId}?import#fragment`,
                expected: 'proxied',
            },
            {
                description: 'a local-execution backend load from SSR',
                id: `${backendId}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
                ssr: true,
                expected: 'untouched',
            },
            {
                description: 'a local-execution-suffixed backend import outside SSR',
                id: `${backendId}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
                expected: 'proxied',
            },
            {
                description: 'a local-execution-suffixed non-backend helper',
                id: `/build/src/helper.ts${LOCAL_EXECUTION_LOAD_SUFFIX}`,
                ssr: true,
                expected: 'untouched',
            },
            {
                description: 'a backend file whose query mentions node_modules',
                id: `${backendId}?from=/node_modules/pkg/`,
                expected: 'proxied',
            },
            {
                description: 'a \\0-prefixed virtual backend id while cwd is inside node_modules',
                id: '\0virtual.backend.ts',
                cwd: nodeModulesPackageDirectory,
                expected: 'proxied',
            },
            {
                description: 'a \\0-prefixed proxy of a node_modules backend file',
                id: '\0/build/node_modules/pkg/remote.backend.ts?commonjs-proxy',
                expected: 'untouched',
            },
            {
                description: 'a Windows-separator backend id',
                id: 'C:\\proj\\src\\a.backend.ts',
                buildRoot: 'C:\\proj',
                outDir: 'C:\\proj\\dist',
                expected: 'proxied',
            },
            {
                description: 'a Windows drive backend id with forward slashes',
                id: 'C:/proj/src/a.backend.ts',
                buildRoot: 'C:\\proj',
                outDir: 'C:\\proj\\dist',
                expected: 'proxied',
            },
            {
                description: 'a Windows-separator backend id inside node_modules',
                id: 'C:\\proj\\node_modules\\pkg\\a.backend.ts',
                buildRoot: 'C:\\proj',
                outDir: 'C:\\proj\\dist',
                expected: 'untouched',
            },
            {
                description: 'a backend file in an app under a dist ancestor',
                id: '/srv/dist/my-app/src/a.backend.ts',
                buildRoot: '/srv/dist/my-app',
                outDir: '/srv/dist/my-app/dist',
                expected: 'proxied',
            },
            {
                description: 'a backend file in an app under a node_modules_legacy ancestor',
                id: '/x/node_modules_legacy/app/src/a.backend.ts',
                buildRoot: '/x/node_modules_legacy/app',
                outDir: '/x/node_modules_legacy/app/dist',
                expected: 'proxied',
            },
            {
                description: 'a backend file in an app under a node_modules ancestor',
                id: '/home/user/node_modules/app/src/a.backend.ts',
                buildRoot: '/home/user/node_modules/app',
                outDir: '/home/user/node_modules/app/dist',
                expected: 'proxied',
            },
            {
                description:
                    'a hoisted package backend file beside an app under a node_modules ancestor',
                id: '/home/user/node_modules/pkg/a.backend.ts',
                buildRoot: '/home/user/node_modules/app',
                outDir: '/home/user/node_modules/app/dist',
                expected: 'untouched',
            },
            {
                description: 'a linked backend file outside the build root',
                id: '/repo/shared/a.backend.ts',
                buildRoot: '/repo/app',
                outDir: '/repo/app/dist',
                expected: 'proxied',
            },
            {
                description: 'a backend file in a node_modules_compat directory',
                id: '/build/src/node_modules_compat/a.backend.ts',
                expected: 'proxied',
            },
            {
                description: 'a backend file in a node_modules package',
                id: '/build/node_modules/pkg/remote.backend.ts',
                expected: 'untouched',
            },
            {
                description:
                    'a backend file in a hoisted node_modules package above the build root',
                id: '/node_modules/pkg/remote.backend.ts',
                expected: 'untouched',
            },
            {
                description: 'a backend file in the .yarn cache',
                id: '/build/.yarn/cache/pkg/remote.backend.ts',
                expected: 'untouched',
            },
            {
                description: 'a backend file in the build outDir',
                id: '/build/dist/assets/built.backend.js',
                expected: 'untouched',
            },
            {
                description: 'a backend file when the outDir is the build root',
                id: backendId,
                outDir: '/build',
                expected: 'proxied',
            },
        ];

        const getPluginForCase = ({
            buildRoot = '/build',
            outDir = '/build/dist',
        }: TransformCase) =>
            getVitePlugin({
                ...defaultOptions,
                context: {
                    ...defaultOptions.context,
                    buildRoot,
                    bundler: { ...defaultOptions.context.bundler, outDir },
                },
            });

        const getOutcome = (result: unknown): string => {
            if (result === null) {
                return 'untouched';
            }
            const transformedCode = extractTransformedCode(result);
            return transformedCode?.includes('executeBackendFunction') ? 'proxied' : 'unexpected';
        };

        test('Should keep only the backend-file include in the native filter', () => {
            const plugin = getVitePlugin(defaultOptions);
            const { filter } = getTransformObject(plugin);

            expect(filter?.id).toEqual({ include: [BACKEND_FILE_WITH_QUERY_RE] });
        });

        test.each(transformCases)(
            'Should leave the handler result $expected for $description',
            (transformCase) => {
                const originalCwd = process.cwd();
                const plugin = getPluginForCase(transformCase);
                const handler = getTransformHandler(plugin);

                let result: unknown;
                try {
                    process.chdir(transformCase.cwd ?? originalCwd);
                    result = handler.call(
                        transformContext,
                        transformCase.code ?? backendCode,
                        transformCase.id,
                        { ssr: transformCase.ssr },
                    );
                } finally {
                    process.chdir(originalCwd);
                }
                const outcome = getOutcome(result);

                expect(outcome).toBe(transformCase.expected);
            },
        );

        test('Should register a #fragment backend import under the file itself, as a plain import does', () => {
            const plugin = getVitePlugin(defaultOptions);
            const handler = getTransformHandler(plugin);

            const plainResult = handler.call(transformContext, backendCode, backendId, {});
            const fragmentId = `${backendId}#fragment`;
            const fragmentResult = handler.call(transformContext, backendCode, fragmentId, {});
            const plainCode = extractTransformedCode(plainResult);
            const fragmentCode = extractTransformedCode(fragmentResult);

            expect(fragmentCode).toBe(plainCode);
        });

        // unplugin copies raw `vite` hooks onto the plugin, so the handler still skips non-backend ids itself.
        test('Should leave the handler unwrapped after unplugin composes the plugin, and still skip non-backend ids', () => {
            const appsVitePlugin = getVitePlugin(defaultOptions);
            const unpluginOutput = createUnplugin(() => ({
                name: 'apps-under-test',
                vite: appsVitePlugin,
            })).vite();
            const [composedPlugin] = [unpluginOutput].flat();
            const rawTransform = getTransformObject(appsVitePlugin);
            const composedTransform = getTransformObject(composedPlugin);
            const composedHandler = getTransformHandler(composedPlugin);

            const result = composedHandler.call(
                transformContext,
                'export const helper = 1;',
                '/build/src/util.ts',
            );

            expect(composedTransform.handler).toBe(rawTransform.handler);
            expect(result).toBeNull();
        });

        describe('native filter on a real Vite dev server', () => {
            const PIPELINE_STOP_MESSAGE = 'pipeline-stop: probe finished';
            let server: ViteDevServer;
            const idsReachingHandler = new Set<string>();

            beforeAll(async () => {
                const appsVitePlugin = getVitePlugin(defaultOptions);
                const { filter } = getTransformObject(appsVitePlugin);
                const probePlugin: VitePlugin = {
                    name: 'native-filter-probe',
                    enforce: 'pre',
                    transform: {
                        filter,
                        handler(_code, id) {
                            idsReachingHandler.add(id);
                            return null;
                        },
                    },
                };
                // Stops each run before Vite's built-in transforms, which reject ids missing from the module graph.
                const stopPlugin: VitePlugin = {
                    name: 'pipeline-stop',
                    enforce: 'pre',
                    transform() {
                        throw new Error(PIPELINE_STOP_MESSAGE);
                    },
                };
                server = await createServer({
                    configFile: false,
                    root: __dirname,
                    logLevel: 'silent',
                    appType: 'custom',
                    server: { middlewareMode: true, hmr: false, ws: false },
                    optimizeDeps: { noDiscovery: true, include: [] },
                    plugins: [probePlugin, stopPlugin],
                });
                for (const { id, ssr } of transformCases) {
                    const environment = ssr ? server.environments.ssr : server.environments.client;
                    try {
                        await environment.pluginContainer.transform('export const value = 1;', id);
                    } catch (error) {
                        const isPipelineStop =
                            error instanceof Error && error.message.includes(PIPELINE_STOP_MESSAGE);
                        if (!isPipelineStop) {
                            throw error;
                        }
                    }
                }
            });

            afterAll(async () => {
                await server.close();
            });

            const proxiedCases = transformCases.filter(({ expected }) => expected === 'proxied');
            const nonBackendCases = transformCases.filter(
                ({ id }) => !BACKEND_FILE_WITH_QUERY_RE.test(id),
            );

            test.each(proxiedCases)(
                'Should let the native filter reach the handler for $description',
                ({ id }) => {
                    const reachedHandler = idsReachingHandler.has(id);

                    expect(reachedHandler).toBe(true);
                },
            );

            test.each(nonBackendCases)(
                'Should let the native filter skip $description',
                ({ id }) => {
                    const reachedHandler = idsReachingHandler.has(id);

                    expect(reachedHandler).toBe(false);
                },
            );
        });
    });

    describe('resolveId suffix propagation through a plain helper module', () => {
        const entryFile = '/build/src/backend/entry.backend.ts';
        const helperImporter = '/build/src/helper.ts';
        const nestedBackendFile = '/build/src/backend/otherHandler.backend.ts';

        /** Resolves the entry's own `./helper` import, marking `helperImporter` as part of whichever subgraph tracking Set (if any) is active on the AsyncLocalStorage store at call time — the same first hop a real local execution's traversal makes. */
        const resolveEntryToHelper = (resolveIdHandler: Function) =>
            resolveIdHandler.call(
                { resolve: jest.fn(async () => ({ id: helperImporter })) },
                './helper',
                `${entryFile}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
                { ssr: true },
            );

        /** Resolves a nested backend import from the helper — the second hop that should only inherit the suffix if `helperImporter` is still recognized as part of the current subgraph. */
        const resolveHelperToBackendFile = (resolveIdHandler: Function) =>
            resolveIdHandler.call(
                { resolve: jest.fn(async () => ({ id: nestedBackendFile })) },
                './otherHandler.backend',
                helperImporter,
                { ssr: true },
            );

        test('Should give the helper itself a suffixed identity, distinct from an ordinary (unsuffixed) resolution of the same file', async () => {
            const plugin = getVitePlugin(defaultOptions);
            const resolveIdHandler = getResolveIdHandler(plugin);

            const result = await localExecutionResolutionContext.run(new Set(), () =>
                resolveEntryToHelper(resolveIdHandler),
            );

            expect((result as { id: string } | null)?.id).toBe(
                `${helperImporter}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
            );
        });

        test('Should propagate the suffix onto a nested backend import reached through a helper resolved earlier in the same local execution', async () => {
            const plugin = getVitePlugin(defaultOptions);
            const resolveIdHandler = getResolveIdHandler(plugin);

            const result = await localExecutionResolutionContext.run(new Set(), async () => {
                // Chains the first hop's actual returned id into the second call's importer, the
                // same suffixed identity a real nested import from this helper would present.
                const { id: suffixedHelperImporter } = (await resolveEntryToHelper(
                    resolveIdHandler,
                )) as { id: string };
                return resolveIdHandler.call(
                    { resolve: jest.fn(async () => ({ id: nestedBackendFile })) },
                    './otherHandler.backend',
                    suffixedHelperImporter,
                    { ssr: true },
                );
            });

            expect((result as { id: string } | null)?.id).toBe(
                `${nestedBackendFile}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
            );
        });

        // A plain module-level Set (instead of one scoped per execution via AsyncLocalStorage)
        // would still recognize `helperImporter` here, serving real backend code into what
        // should be an ordinary, unrelated SSR resolution of the same helper.
        test('Should NOT propagate the suffix onto the same helper importer once no local execution is in flight, even though an earlier execution already traversed it', async () => {
            const plugin = getVitePlugin(defaultOptions);
            const resolveIdHandler = getResolveIdHandler(plugin);

            // A prior, now-finished local execution traverses entry -> helper.
            await localExecutionResolutionContext.run(new Set(), () =>
                resolveEntryToHelper(resolveIdHandler),
            );

            // Later, unrelated SSR resolution of the same helper importer — outside any local
            // execution's own load.
            const result = await resolveHelperToBackendFile(resolveIdHandler);

            expect(result).toBeNull();
        });

        // The importer-suffix branch must be ssr-scoped too, or a client-mode resolution using
        // an SSR-only suffixed id as importer would inherit the marker and leak real backend code.
        test('Should NOT propagate the suffix through a suffixed importer when the resolution is not SSR', async () => {
            const plugin = getVitePlugin(defaultOptions);
            const resolveIdHandler = getResolveIdHandler(plugin);

            const result = await resolveIdHandler.call(
                { resolve: jest.fn(async () => ({ id: nestedBackendFile })) },
                './otherHandler.backend',
                `${entryFile}${LOCAL_EXECUTION_LOAD_SUFFIX}`,
                { ssr: false },
            );

            expect(result).toBeNull();
        });
    });

    test('Should inject the apps runtime', () => {
        getVitePlugin(defaultOptions);

        expect(mockInject).toHaveBeenCalledWith({
            type: 'file',
            position: InjectPosition.MIDDLE,
            value: expect.stringMatching(/[/\\]apps-runtime\.mjs$/),
        });
    });

    describe('Vite version floor', () => {
        const [minMajor, minMinor] = MIN_VITE_VERSION.split('.').map(Number);
        const olderVite = `${minMajor}.${minMinor - 1}.3`;
        const supportedVite = `${minMajor}.${minMinor}.7`;
        const runningVite = (viteVersion: string) => ({ meta: { viteVersion } });
        const callConfig = (env: Env, importedVersion: string, hookContext?: unknown) => {
            const plugin = getVitePlugin({
                ...defaultOptions,
                context: {
                    ...defaultOptions.context,
                    env,
                    bundler: { ...defaultOptions.context.bundler, version: importedVersion },
                },
            });
            const { config } = plugin ?? {};
            const handler = typeof config === 'object' && config !== null ? config.handler : config;
            if (typeof handler !== 'function') {
                throw new Error('Expected plugin.config to have a function handler');
            }
            const hookArgs = [{}, DEV_SERVER_ENV];
            return () => Reflect.apply(handler, hookContext, hookArgs);
        };

        test.each(['production', 'development'] as const)(
            'Should check the imported version when the config hook has no meta.viteVersion in %s',
            (env) => {
                const refuse = callConfig(env, olderVite);
                const accept = callConfig(env, supportedVite);
                const expectedMessage = unsupportedViteMessage(olderVite);

                expect(refuse).toThrow(expectedMessage);
                expect(accept).not.toThrow();
            },
        );

        test('Should refuse when either the running Vite or the imported vite module is older', () => {
            const olderRunningContext = runningVite(olderVite);
            const supportedRunningContext = runningVite(supportedVite);
            const resolveOlderRunning = callConfig(
                'production',
                supportedVite,
                olderRunningContext,
            );
            const resolveOlderImported = callConfig(
                'production',
                olderVite,
                supportedRunningContext,
            );
            const resolveBoth = callConfig('production', supportedVite, supportedRunningContext);

            expect(resolveOlderRunning).toThrow(unsupportedViteMessage(olderVite, supportedVite));
            expect(resolveOlderImported).toThrow(unsupportedViteMessage(supportedVite, olderVite));
            expect(resolveBoth).not.toThrow();
        });

        test("Should accept this repo's real Vite outside the test env", async () => {
            const plugin = getVitePlugin({
                ...defaultOptions,
                context: {
                    ...defaultOptions.context,
                    env: 'production',
                    bundler: { ...defaultOptions.context.bundler, version: installedViteVersion },
                },
            });
            const resolving = resolveConfig(
                {
                    configFile: false,
                    root: __dirname,
                    logLevel: 'silent',
                    plugins: [{ name: 'apps', ...plugin }],
                },
                'serve',
            );

            await expect(resolving).resolves.toBeDefined();
        });

        test("Should skip the floor in this repo's test env", () => {
            const resolve = callConfig('test', olderVite);

            expect(resolve).not.toThrow();
        });
    });

    // Exact shape: the warmup override lives in configEnvironment, not here.
    test('Should force @datadog/apps-backend and @datadog/action-catalog through the SSR transform pipeline instead of externalizing them', () => {
        // These SDKs ship ESM-only, but Vite's dev-server SSR mode externalizes node_modules by
        // default (a plain require()), which throws "Cannot use import statement outside a
        // module" for them — ssr.noExternal is what server.ssrLoadModule depends on to load them
        // correctly.
        const plugin = getVitePlugin(defaultOptions);
        const configHook = getConfigHandler(plugin);
        const config = configHook();

        expect(config).toEqual({
            ssr: {
                noExternal: ['@datadog/apps-backend', '@datadog/action-catalog'],
            },
            optimizeDeps: { exclude: [] },
            resolve: { dedupe: ['@datadog/apps-backend', '@datadog/action-catalog'] },
        });
    });

    const countWarmupNotices = () =>
        mockLogFn.mock.calls.filter(
            ([text, level]) => level === 'warn' && String(text).includes(SSR_WARMUP_SETTING),
        ).length;

    const ssrWarmupCases: Array<{
        description: string;
        userConfig: UserConfig;
        environmentName?: string;
        mergedOptions: EnvironmentOptions;
        configEnv?: Partial<ConfigEnv>;
        expectedOverride: boolean;
        expectedNotices: number;
    }> = [
        {
            description: 'server.preTransformRequests is on',
            userConfig: { server: { preTransformRequests: true } },
            mergedOptions: {},
            expectedOverride: true,
            expectedNotices: 1,
        },
        {
            description: 'the merged SSR dev.preTransformRequests is on',
            userConfig: {},
            mergedOptions: { dev: { preTransformRequests: true } },
            expectedOverride: true,
            expectedNotices: 1,
        },
        {
            description: 'no warmup setting is given',
            userConfig: {},
            mergedOptions: {},
            expectedOverride: true,
            expectedNotices: 0,
        },
        {
            description: 'server.preTransformRequests is on but the SSR environment turns it off',
            userConfig: { server: { preTransformRequests: true } },
            mergedOptions: { dev: { preTransformRequests: false } },
            expectedOverride: true,
            expectedNotices: 0,
        },
        {
            description: 'it is vite preview',
            userConfig: { server: { preTransformRequests: true } },
            mergedOptions: {},
            configEnv: { isPreview: true },
            expectedOverride: false,
            expectedNotices: 0,
        },
        {
            description: 'it is a build',
            userConfig: { server: { preTransformRequests: true } },
            mergedOptions: {},
            configEnv: { command: 'build' },
            expectedOverride: false,
            expectedNotices: 0,
        },
        {
            description: 'the environment is not SSR',
            userConfig: { server: { preTransformRequests: true } },
            environmentName: 'client',
            mergedOptions: {},
            expectedOverride: false,
            expectedNotices: 0,
        },
    ];
    test.each(ssrWarmupCases)(
        'Should turn SSR import warmup off: $expectedOverride, with $expectedNotices notice(s), when $description',
        ({
            userConfig,
            environmentName,
            mergedOptions,
            configEnv,
            expectedOverride,
            expectedNotices,
        }) => {
            const plugin = getVitePlugin(defaultOptions);
            const configHook = getConfigHandler(plugin);
            const configEnvironment = getConfigEnvironmentHandler(plugin);
            const env = { ...DEV_SERVER_ENV, ...configEnv };

            configHook(userConfig);
            const environmentOptions = configEnvironment(
                environmentName ?? 'ssr',
                mergedOptions,
                env,
            );

            const ssrWarmup = environmentOptions?.dev?.preTransformRequests;
            expect(ssrWarmup === false).toBe(expectedOverride);
            expect(countWarmupNotices()).toBe(expectedNotices);
        },
    );

    test('Should give the SSR import warmup notice only once', () => {
        const plugin = getVitePlugin(defaultOptions);
        const configEnvironment = getConfigEnvironmentHandler(plugin);
        const mergedOptions = { dev: { preTransformRequests: true } };

        configEnvironment('ssr', mergedOptions, DEV_SERVER_ENV);
        configEnvironment('ssr', mergedOptions, DEV_SERVER_ENV);

        expect(countWarmupNotices()).toBe(1);
    });

    // Without auth both endpoints are off, and dev-verify sends every execution to the cloud.
    test.each([
        { scenario: 'no authentication', mode: 'development', withAuth: false, runsLocally: false },
        { scenario: 'dev-verify mode', mode: DEV_VERIFY_MODE, withAuth: true, runsLocally: false },
        { scenario: 'local execution', mode: 'development', withAuth: true, runsLocally: true },
    ])(
        'Should run backend functions in child processes and check local Node only when local execution can run ($scenario)',
        ({ mode, withAuth, runsLocally }) => {
            const plugin = getVitePlugin(defaultOptions);
            const createMiddleware = jest.spyOn(devServer, 'createDevServerMiddleware');
            const createExecutor = jest.spyOn(localExecutionProcess, 'createChildProcessExecutor');
            const runnerPath = '/build/node_modules/vite/dist/node/module-runner.js';
            const resolveRunner = jest
                .spyOn(localExecutionProcess, 'resolveViteModuleRunner')
                .mockReturnValue(runnerPath);
            const hot = { handleInvoke: jest.fn(async () => ({})) };
            const configureServer = getConfigureServer(plugin);
            const realVersion = Object.getOwnPropertyDescriptor(process.versions, 'node');
            const restoreEnv = clearDatadogEnv();

            try {
                Object.defineProperty(process.versions, 'node', {
                    value: NODE_WITHOUT_WEBSOCKET,
                    configurable: true,
                });
                if (withAuth) {
                    process.env.DD_API_KEY = 'test-api-key';
                    process.env.DD_APP_KEY = 'test-app-key';
                }
                configureServer({
                    middlewares: { use: jest.fn() },
                    ssrLoadModule: jest.fn(),
                    config: fakeServerConfig(mode),
                    environments: { ssr: { hot, config: { dev: {} } } },
                });

                const executeLocally = createMiddleware.mock.calls[0]?.[14];
                expect(typeof executeLocally).toBe(runsLocally ? 'function' : 'undefined');
                const executorOptions = createExecutor.mock.calls.map(([options]) => ({
                    invokeChannel: options.invokeChannel,
                    moduleRunnerPath: options.moduleRunnerPath,
                }));
                const expectedOptions = { invokeChannel: hot, moduleRunnerPath: runnerPath };
                expect(executorOptions).toEqual(runsLocally ? [expectedOptions] : []);
                const warning = localNodeWarning(NODE_WITHOUT_WEBSOCKET);
                const warnings = mockLogFn.mock.calls.filter(([message]) => message === warning);
                expect(warnings).toEqual(runsLocally ? [[warning, 'warn']] : []);
            } finally {
                restoreEnv();
                createMiddleware.mockRestore();
                createExecutor.mockRestore();
                resolveRunner.mockRestore();
                if (realVersion) {
                    Object.defineProperty(process.versions, 'node', realVersion);
                }
            }
        },
    );

    test('Should give local runs the configured credential IDs and the code connection labels', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const createMiddleware = jest.spyOn(devServer, 'createDevServerMiddleware');
        const configuredId = '5c1a1b0e-0000-4000-8000-000000000001';
        const codeId = '5c1a1b0e-0000-4000-8000-000000000002';
        const connectionLabels = [{ label: 'api', fallbackConnectionId: codeId }];
        const spies = [
            jest
                .spyOn(appConfigResolver, 'resolveAppConfigCredentialIds')
                .mockReturnValue([configuredId]),
            jest.spyOn(viteParseAst, 'loadViteParseAst').mockResolvedValue(jest.fn()),
            jest
                .spyOn(devServerModuleGraph, 'collectModuleGraphFromServer')
                .mockResolvedValue(new Map()),
            jest.spyOn(connectionLabelsHelper, 'loadConnectionLabelsHelper').mockResolvedValue({
                helper: undefined,
                labelRule: { unavailableReason: 'unused' },
            }),
            jest
                .spyOn(extractConnections, 'extractConnectionsFromModuleGraph')
                .mockReturnValue({ connectionIds: [codeId], connectionLabels }),
        ];
        const restoreEnv = clearDatadogEnv();

        try {
            process.env.DD_API_KEY = 'test-api-key';
            process.env.DD_APP_KEY = 'test-app-key';
            getConfigureServer(plugin)({
                middlewares: { use: jest.fn() },
                ssrLoadModule: jest.fn(),
                config: fakeServerConfig('development'),
                environments: { ssr: { hot: { handleInvoke: jest.fn() }, config: { dev: {} } } },
            });

            const getConnections = createMiddleware.mock.calls[0]?.[2];
            const connections = await getConnections?.('/build/src/handler.backend.ts');
            expect(connections).toEqual({
                connectionIds: [configuredId, codeId],
                connectionLabels,
            });
        } finally {
            restoreEnv();
            createMiddleware.mockRestore();
            for (const spy of spies) {
                spy.mockRestore();
            }
        }
    });

    const appTypeCases: {
        description: string;
        appType: string | undefined;
        middlewareCount: number;
    }[] = [
        {
            description:
                'register only the backend function routes for a host that serves its own HTML',
            appType: SELF_SERVED_APP_TYPE,
            middlewareCount: 1,
        },
        {
            description: 'register the app CSP and origin-gap warnings for the default app type',
            appType: undefined,
            middlewareCount: 3,
        },
    ];

    test.each(appTypeCases)('Should $description', ({ appType, middlewareCount }) => {
        const plugin = getVitePlugin(defaultOptions);
        const use = jest.fn();
        const configureServer = getConfigureServer(plugin);
        const restoreEnv = clearDatadogEnv();

        try {
            configureServer({
                middlewares: { use },
                ssrLoadModule: jest.fn(),
                config: { ...fakeServerConfig('development'), appType },
            });
        } finally {
            restoreEnv();
        }

        expect(use).toHaveBeenCalledTimes(middlewareCount);
    });

    test('Should register only the backend function routes under Vitest', () => {
        const plugin = getVitePlugin(defaultOptions);
        const use = jest.fn();
        const configureServer = getConfigureServer(plugin);
        const restoreEnv = clearDatadogEnv();
        process.env.VITEST = 'true';

        try {
            configureServer({
                middlewares: { use },
                ssrLoadModule: jest.fn(),
                config: fakeServerConfig('development'),
            });
        } finally {
            delete process.env.VITEST;
            restoreEnv();
        }

        expect(use).toHaveBeenCalledTimes(1);
    });

    test("Should hand the middleware Vite's default server conditions", () => {
        const middlewareSpy = jest.spyOn(devServer, 'createDevServerMiddleware');
        const defaultServerConditions = ['module', 'node'];
        const bundler = { ...mockVite, defaultServerConditions };
        const plugin = getVitePlugin({ ...defaultOptions, bundler });
        const configureServer = getConfigureServer(plugin);
        const use = jest.fn();
        const ssrLoadModule = jest.fn();
        const config = fakeServerConfig(DEV_VERIFY_MODE);

        configureServer({ middlewares: { use }, ssrLoadModule, config });

        const [middlewareArgs] = middlewareSpy.mock.calls;
        const passedConditions = middlewareArgs[11];
        expect(passedConditions).toBe(defaultServerConditions);
    });

    test("Should hand the middleware the app identity read from the project's app config", () => {
        const middlewareSpy = jest.spyOn(devServer, 'createDevServerMiddleware');
        const identity = { identifier: '5cf28549-4f3f-432b-9039-bc841ed2b1e1', name: 'My App' };
        const readIdentitySpy = jest
            .spyOn(appIdentity, 'readAppIdentity')
            .mockReturnValue(identity);
        const plugin = getVitePlugin(defaultOptions);
        const configureServer = getConfigureServer(plugin);
        const config = fakeServerConfig('development');

        configureServer({ middlewares: { use: jest.fn() }, ssrLoadModule: jest.fn(), config });

        const { buildRoot } = defaultOptions.context;
        expect(readIdentitySpy).toHaveBeenCalledWith(buildRoot, expect.anything());
        const [middlewareArgs] = middlewareSpy.mock.calls;
        expect(middlewareArgs[12]).toBe(identity);
    });

    // Uses the real configureServer hook, not createDevServerMiddleware directly, to catch mode-forwarding regressions.
    test('Should route /__dd/executeAction to the cloud path when configureServer sees a dev-verify server.config.mode', async () => {
        const plugin = getVitePlugin(defaultOptions);
        const transformHandler = getTransformHandler(plugin);

        await transformHandler.call(
            {
                parse: parseAst,
                resolve: jest.fn(async () => null),
                load: jest.fn(async () => null),
                addWatchFile: jest.fn(),
            },
            `
                export function myHandler() {}
                export function otherFunc() {}
            `,
            '/build/src/backend/myHandler.backend.ts',
        );

        // Unlike closeBundle's default mock (chunk metadata only), the cloud path bundles first and logs code.length, so this needs a real chunk `code`.
        mockViteBuild.mockImplementation(async (config) => {
            await emitModuleParsed(
                config,
                '/build/src/backend/myHandler.backend.ts',
                'export function myHandler() {} export function otherFunc() {}',
            );
            return {
                output: [{ type: 'chunk', isEntry: true, name: bundleName1, code: '// bundled' }],
            };
        });

        const use = jest.fn();
        const ssrLoadModule = jest.fn();
        const configureServer = getConfigureServer(plugin);
        // configureServer resolves auth from the environment; restored immediately after use.
        const restoreEnv = clearDatadogEnv();
        process.env.DD_API_KEY = 'test-api-key';
        process.env.DD_APP_KEY = 'test-app-key';
        configureServer({
            middlewares: { use },
            ssrLoadModule,
            config: fakeServerConfig(DEV_VERIFY_MODE),
        });
        restoreEnv();

        expect(use).toHaveBeenCalledTimes(3);
        const [registeredMiddleware] = use.mock.calls[2];
        if (!isDevServerMiddleware(registeredMiddleware)) {
            throw new Error(
                'Expected middlewares.use to have been called with a middleware function',
            );
        }
        const middleware = registeredMiddleware;

        const apiScope = nock(DD_API_ORIGIN)
            .post('/api/v2/app-builder/queries/preview-async')
            .reply(200, { data: { id: 'receipt-dev-verify' } })
            .get('/api/v2/app-builder/queries/execution-long-polling/receipt-dev-verify')
            .reply(200, {
                data: {
                    attributes: {
                        done: true,
                        outputs: { data: { result: 'via cloud' } },
                    },
                },
            });

        const req = createMockRequest('/__dd/executeAction', {
            functionName: bundleName1,
            args: ['world'],
        });
        const res = createMockResponse();

        middleware(req, res, jest.fn());
        await res.done;

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.getBody());
        expect(body.result).toEqual({ data: { result: 'via cloud' } });
        expect(apiScope.isDone()).toBe(true);
        expect(ssrLoadModule).not.toHaveBeenCalled();
    });
});

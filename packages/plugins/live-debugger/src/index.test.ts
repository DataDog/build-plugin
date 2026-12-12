// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { ChunkInfo, OptionsWithDefaults } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import { getContextMock, getGetPluginsArg, getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import type { UnpluginBuildContext, UnpluginContext } from 'unplugin';

import { DEFAULT_FILE_EXTENSIONS, PLUGIN_NAME } from './constants';
import { getLiveDebuggerPlugin, getPlugins, helpers } from './index';
import { getRuntimeBootstrap } from './runtime-bootstrap';
import type { LiveDebuggerOptions, LiveDebuggerOptionsWithDefaults } from './types';
import { validateOptions } from './validate';

const makeOptions = (
    overrides: Partial<LiveDebuggerOptionsWithDefaults> = {},
): LiveDebuggerOptionsWithDefaults => ({
    version: '1.0.0',
    service: undefined,
    enableGit: false,
    debugId: false,
    include: [],
    exclude: [/\/node_modules\//],
    fileExtensions: [...DEFAULT_FILE_EXTENSIONS],
    honorSkipComments: false,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: false,
    ...overrides,
});

const mockContext = getContextMock({ buildRoot: '/' });

const mockBuildContext: UnpluginBuildContext & UnpluginContext = {
    addWatchFile: jest.fn(),
    emitFile: jest.fn(),
    getWatchFiles: jest.fn(() => []),
    parse: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
};

const mockLog = {
    getLogger: jest.fn(),
    time: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
};

beforeEach(() => {
    jest.clearAllMocks();
});

function getTransformHook(plugin: ReturnType<typeof getLiveDebuggerPlugin>) {
    const transform = plugin.transform;

    if (typeof transform !== 'object' || transform === null || !('handler' in transform)) {
        throw new Error('Expected transform to be an ObjectHook with a handler');
    }

    return transform;
}

// Returns null when the plugin leaves the file unchanged.
function getHandler(
    options: LiveDebuggerOptionsWithDefaults,
): (code: string, id: string) => { code: string } | null {
    const { handler } = getTransformHook(getLiveDebuggerPlugin(options, mockContext));
    return (code: string, id: string) => {
        const result = handler.call(mockBuildContext, code, id);
        if (result === null) {
            return null;
        }
        if (typeof result === 'object' && 'code' in result) {
            return { code: result.code };
        }
        throw new Error('Unexpected handler result');
    };
}

describe('getLiveDebuggerPlugin', () => {
    describe('DD_LD_LIMIT', () => {
        const ORIGINAL_LIMIT = process.env.DD_LD_LIMIT;

        afterEach(() => {
            if (ORIGINAL_LIMIT === undefined) {
                delete process.env.DD_LD_LIMIT;
            } else {
                process.env.DD_LD_LIMIT = ORIGINAL_LIMIT;
            }
            jest.resetModules();
        });

        it('should not count files without functions toward DD_LD_LIMIT', () => {
            process.env.DD_LD_LIMIT = '1';

            jest.isolateModules(() => {
                const { getLiveDebuggerPlugin: freshGetPlugin } =
                    require('./index') as typeof import('./index');
                const plugin = freshGetPlugin(makeOptions(), mockContext);
                const transform = plugin.transform;

                if (
                    typeof transform !== 'object' ||
                    transform === null ||
                    !('handler' in transform)
                ) {
                    throw new Error('Expected transform to be an ObjectHook with a handler');
                }

                const handler = (code: string, id: string) => {
                    const result = transform.handler.call(mockBuildContext, code, id);
                    if (result === null) {
                        return null;
                    }
                    if (typeof result === 'object' && 'code' in result) {
                        return { code: result.code };
                    }
                    throw new Error('Unexpected handler result');
                };

                // A file without functions should not consume DD_LD_LIMIT quota
                handler('const x = 42;', '/src/constants.ts');

                // The first file WITH functions should still be instrumented
                const result = handler('function f() { return 1; }', '/src/utils.ts');
                expect(result?.code).toContain('globalThis.$dd');
            });
        });

        it('should stop instrumenting after DD_LD_LIMIT files with functions', () => {
            process.env.DD_LD_LIMIT = '1';

            jest.isolateModules(() => {
                const { getLiveDebuggerPlugin: freshGetPlugin } =
                    require('./index') as typeof import('./index');
                const plugin = freshGetPlugin(makeOptions(), mockContext);
                const transform = plugin.transform;

                if (
                    typeof transform !== 'object' ||
                    transform === null ||
                    !('handler' in transform)
                ) {
                    throw new Error('Expected transform to be an ObjectHook with a handler');
                }

                const handler = (code: string, id: string) => {
                    const result = transform.handler.call(mockBuildContext, code, id);
                    if (result === null) {
                        return null;
                    }
                    if (typeof result === 'object' && 'code' in result) {
                        return { code: result.code };
                    }
                    throw new Error('Unexpected handler result');
                };

                // First file with functions — within limit
                const result1 = handler('function f() { return 1; }', '/src/a.ts');
                expect(result1?.code).toContain('globalThis.$dd');

                // Second file with functions — exceeds limit, left unchanged
                const result2 = handler('function g() { return 2; }', '/src/b.ts');
                expect(result2).toBeNull();
            });
        });
    });

    describe('child-compilation include-filter fallback', () => {
        it('should skip files not matching any include pattern', () => {
            const handler = getHandler(makeOptions({ include: [/\.tsx?$/] }));
            const code = 'function f() { return 1; }';

            expect(handler(code, '/src/utils.js')).toBeNull();
        });

        it('should process files matching an include pattern', () => {
            const handler = getHandler(makeOptions({ include: [/\.tsx?$/] }));
            const code = 'function f() { return 1; }';

            expect(handler(code, '/src/utils.ts')?.code).toContain('globalThis.$dd');
        });

        it.each(DEFAULT_FILE_EXTENSIONS)(
            'should process the default %s file extension',
            (extension) => {
                const handler = getHandler(makeOptions({ include: [], exclude: [] }));
                const code = 'function f() { return 1; }';

                expect(handler(code, `/src/utils${extension}`)?.code).toContain('globalThis.$dd');
            },
        );

        it('should apply the extension filter independently of a broad include glob', () => {
            const handler = getHandler(
                makeOptions({
                    include: ['**/src/**'],
                    exclude: [],
                }),
            );
            const code = 'function f() { return 1; }';

            expect(handler(code, '/project/src/styles.css')).toBeNull();
            expect(handler(code, '/project/src/utils.ts')?.code).toContain('globalThis.$dd');
        });

        it('should process a custom file extension', () => {
            const handler = getHandler(
                makeOptions({
                    include: ['**/src/**'],
                    exclude: [],
                    fileExtensions: ['.vue'],
                }),
            );
            const code = 'function f() { return 1; }';

            expect(handler(code, '/project/src/component.vue')?.code).toContain('globalThis.$dd');
            expect(handler(code, '/project/src/utils.ts')).toBeNull();
        });

        it('should process any file extension when configured with "all"', () => {
            const handler = getHandler(
                makeOptions({
                    include: ['**/src/**'],
                    exclude: [],
                    fileExtensions: 'all',
                }),
            );
            const code = 'function f() { return 1; }';

            expect(handler(code, '/project/src/anything.xyz')?.code).toContain('globalThis.$dd');
        });

        it('should match file extensions case-insensitively before an ID query', () => {
            const handler = getHandler(makeOptions({ include: [], exclude: [] }));
            const code = 'function f() { return 1; }';

            expect(handler(code, '/src/component.TSX?loader=transformed')?.code).toContain(
                'globalThis.$dd',
            );
        });

        it('should exclude files matching an exclude pattern even if included', () => {
            const handler = getHandler(
                makeOptions({
                    include: [/\.[jt]sx?$/],
                    exclude: [/node_modules/],
                }),
            );
            const code = 'function f() { return 1; }';

            expect(handler(code, '/node_modules/dep/index.ts')).toBeNull();
        });

        it('should support glob include patterns', () => {
            const handler = getHandler(makeOptions({ include: ['src/**'], exclude: [] }));
            const code = 'function f() { return 1; }';
            const projectRoot = process.cwd();

            expect(handler(code, `${projectRoot}/src/utils.ts`)?.code).toContain('globalThis.$dd');
            expect(handler(code, `${projectRoot}/vendor/lib.ts`)).toBeNull();
        });

        it('should support glob exclude patterns', () => {
            const handler = getHandler(
                makeOptions({
                    include: [],
                    exclude: ['vendor/**'],
                }),
            );
            const code = 'function f() { return 1; }';
            const projectRoot = process.cwd();

            expect(handler(code, `${projectRoot}/src/utils.ts`)?.code).toContain('globalThis.$dd');
            expect(handler(code, `${projectRoot}/vendor/lib.ts`)).toBeNull();
        });
    });

    describe('top-level this', () => {
        // Rollup and Vite builds are covered in sourcemap.integration.test.ts.
        it("should pass this when neither Rollup's nor Vite's buildStart has run", () => {
            const handler = getHandler(makeOptions({ include: [], exclude: [] }));
            const result = handler('export const double = (x) => x * 2;', '/src/utils.js');

            expect(result?.code).toContain('?.({x},this)');
        });
    });

    describe('optional-chaining target detection', () => {
        const sampleCode = 'function f(x) { return x + 1; }';

        it('should fall back to ES2015 syntax when esbuild disables optional-chain via supported', () => {
            const plugin = getLiveDebuggerPlugin(
                makeOptions({ include: [], exclude: [] }),
                getContextMock({ buildRoot: '/', getLogger: jest.fn(() => mockLog) }),
            );
            plugin.esbuild?.setup?.({
                initialOptions: { target: 'es2020', supported: { 'optional-chain': false } },
                onStart: jest.fn(),
                onEnd: jest.fn(),
            } as never);
            const { handler } = getTransformHook(plugin);
            const result = handler.call(mockBuildContext, sampleCode, '/src/a.js') as {
                code: string;
            };

            expect(result.code).toContain('globalThis.$dd&&$dd.');
            expect(result.code).not.toContain('?.');
        });

        it('should fall back to ES2015 syntax when Vite esbuild disables optional-chain via supported', () => {
            const plugin = getLiveDebuggerPlugin(
                makeOptions({ include: [], exclude: [] }),
                getContextMock({ buildRoot: '/', getLogger: jest.fn(() => mockLog) }),
            );
            const configResolved = plugin.vite?.configResolved;
            const fn =
                typeof configResolved === 'function' ? configResolved : configResolved?.handler;
            fn?.call(
                {} as never,
                {
                    command: 'build',
                    build: { target: 'es2020' },
                    esbuild: { supported: { 'optional-chain': false } },
                } as never,
            );
            const { handler } = getTransformHook(plugin);
            const result = handler.call(mockBuildContext, sampleCode, '/src/a.js') as {
                code: string;
            };

            expect(result.code).toContain('globalThis.$dd&&$dd.');
            expect(result.code).not.toContain('?.');
        });

        it.each(['webpack', 'rspack'] as const)(
            'should read %s output.environment.optionalChaining after defaults are applied in afterEnvironment',
            (bundler) => {
                const plugin = getLiveDebuggerPlugin(
                    makeOptions({ include: [], exclude: [] }),
                    getContextMock({ buildRoot: '/', getLogger: jest.fn(() => mockLog) }),
                );
                let afterEnvironmentCb: (() => void) | undefined;
                const options: { output?: { environment?: { optionalChaining?: boolean } } } = {};
                plugin[bundler]?.({
                    options,
                    hooks: {
                        afterEnvironment: {
                            tap: (_name: string, cb: () => void) => {
                                afterEnvironmentCb = cb;
                            },
                        },
                        compilation: { tap: jest.fn() },
                        afterEmit: { tapPromise: jest.fn() },
                    },
                } as never);

                // Simulate applyWebpackOptionsDefaults / applyRspackOptionsDefaults setting optionalChaining = false
                options.output = { environment: { optionalChaining: false } };
                afterEnvironmentCb?.();

                const { handler } = getTransformHook(plugin);
                const result = handler.call(mockBuildContext, sampleCode, '/src/a.js') as {
                    code: string;
                };

                expect(result.code).toContain('globalThis.$dd&&$dd.');
                expect(result.code).not.toContain('?.');
            },
        );
    });

    describe('source-map composition', () => {
        const LINES_SHIFTED = 4;

        const buildShiftedInputMap = (sourcePath: string, source: string): string =>
            JSON.stringify({
                version: 3,
                sources: [sourcePath],
                sourcesContent: [source],
                names: [],
                mappings:
                    ';'.repeat(LINES_SHIFTED) +
                    source
                        .split('\n')
                        .map((_, idx) => (idx === 0 ? 'AAAA' : 'AACA'))
                        .join(';'),
            });

        const makeBuildContext = (
            inputSourceMap?: string | null,
        ): UnpluginBuildContext & UnpluginContext => ({
            ...mockBuildContext,
            getNativeBuildContext: () => ({
                framework: 'rspack',
                compiler: {} as never,
                compilation: {} as never,
                inputSourceMap,
            }),
        });

        const callHandler = (
            ctx: UnpluginBuildContext & UnpluginContext,
            code: string,
            id: string,
        ) => {
            const pluginContext = getContextMock({
                buildRoot: '/',
                getLogger: jest.fn(() => mockLog),
            });
            const plugin = getLiveDebuggerPlugin(
                makeOptions({ include: [], exclude: [] }),
                pluginContext,
            );
            const { handler } = getTransformHook(plugin);
            const result = handler.call(ctx, code, id);
            if (typeof result !== 'object' || result === null || !('code' in result)) {
                throw new Error('Unexpected handler result');
            }
            return result;
        };

        it('composes its delta map with the previous loader so positions resolve to original-source lines', async () => {
            const original = 'function getDebuggerServicesStatus() { return 0; }';
            const id = '/src/use-debugger-services.hook.ts';
            const postLoader = `// banner\n// banner\n// banner\n// banner\n${original}`;
            const inputMap = buildShiftedInputMap(id, original);

            const ctx = makeBuildContext(inputMap);
            const result = callHandler(ctx, postLoader, id);

            expect(result.map).toBeDefined();

            const lines = result.code.split('\n');
            const entryLineIndex = lines.findIndex((line) => line.includes('globalThis.$dd?.'));
            expect(entryLineIndex).toBeGreaterThan(-1);
            const entryColumn = lines[entryLineIndex].indexOf('globalThis.$dd?.');

            const { originalPositionFor, TraceMap } = await import('@jridgewell/trace-mapping');
            const traceMap = new TraceMap(
                typeof result.map === 'string' ? result.map : JSON.parse(String(result.map)),
            );
            const original_pos = originalPositionFor(traceMap, {
                line: entryLineIndex + 1,
                column: entryColumn,
            });

            expect(original_pos.line).toBe(1);
            expect(original_pos.source).toBe(id);
        });

        it('returns the magic-string map verbatim when the previous loader did not provide one', async () => {
            const id = '/src/utils.ts';
            const code = 'function f() { return 1; }';

            // No inputSourceMap, no getNativeBuildContext at all.
            const result = callHandler(mockBuildContext, code, id);
            expect(result.map).toBeDefined();

            const map = JSON.parse(String(result.map));
            expect(map.sources).toContain(id);
        });

        it('leaves a file without instrumentable functions unchanged so its map is kept', () => {
            const plugin = getLiveDebuggerPlugin(
                makeOptions({ include: [], exclude: [] }),
                mockContext,
            );
            const { handler } = getTransformHook(plugin);
            const result = handler.call(mockBuildContext, 'const x = 42;', '/src/utils.ts');
            expect(result).toBeNull();
        });

        it('falls back to the un-composed map and logs an error when composition throws', () => {
            const id = '/src/utils.ts';
            const code = 'function f() { return 1; }';

            const ctx = makeBuildContext('not a valid sourcemap, this should throw');
            const result = callHandler(ctx, code, id);

            expect(result.map).toBeDefined();
            expect(() => JSON.parse(String(result.map))).not.toThrow();

            expect(mockLog.error).toHaveBeenCalledWith(
                expect.stringContaining('Failed to compose source map'),
                expect.objectContaining({ forward: true }),
            );
        });
    });

    describe('error handling', () => {
        it('should leave the file unchanged when transformCode throws', () => {
            jest.isolateModules(() => {
                jest.doMock('./transform', () => ({
                    transformCode: () => {
                        throw new Error('boom');
                    },
                }));
                const { getLiveDebuggerPlugin: freshGetPlugin } =
                    require('./index') as typeof import('./index');

                const ctx = getContextMock({
                    buildRoot: '/',
                    getLogger: jest.fn(() => mockLog),
                });
                const plugin = freshGetPlugin(makeOptions({ include: [], exclude: [] }), ctx);
                const transform = plugin.transform;

                if (
                    typeof transform !== 'object' ||
                    transform === null ||
                    !('handler' in transform)
                ) {
                    throw new Error('Expected transform to be an ObjectHook with a handler');
                }

                const code = 'function f() { return 1; }';
                const result = transform.handler.call(mockBuildContext, code, '/src/a.ts');
                expect(result).toBeNull();
                expect(mockLog.error).toHaveBeenCalledWith(
                    expect.stringContaining('Instrumentation Error'),
                    expect.objectContaining({ forward: true }),
                );
            });
        });
    });

    describe('buildEnd', () => {
        it('should log stats after instrumenting files', () => {
            const ctx = getContextMock({
                buildRoot: '/',
                getLogger: jest.fn(() => mockLog),
            });
            const plugin = getLiveDebuggerPlugin(makeOptions({ include: [], exclude: [] }), ctx);
            const { handler } = getTransformHook(plugin);

            handler.call(mockBuildContext, 'function f() { return 1; }', '/src/a.ts');

            plugin.buildEnd!.call(mockBuildContext);

            expect(mockLog.info).toHaveBeenCalledWith(
                expect.stringContaining('Live Debugger:'),
                expect.objectContaining({
                    forward: true,
                    context: expect.objectContaining({
                        instrumentedCount: expect.any(Number),
                        totalFunctions: expect.any(Number),
                        transformedFileCount: expect.any(Number),
                    }),
                }),
            );
        });

        it('should not log when no functions were found', () => {
            const ctx = getContextMock({
                buildRoot: '/',
                getLogger: jest.fn(() => mockLog),
            });
            const plugin = getLiveDebuggerPlugin(makeOptions({ include: [], exclude: [] }), ctx);
            const { handler } = getTransformHook(plugin);

            handler.call(mockBuildContext, 'const x = 42;', '/src/a.ts');

            plugin.buildEnd!.call(mockBuildContext);

            expect(mockLog.info).not.toHaveBeenCalled();
        });
    });
});

describe('getPlugins', () => {
    const chunk: ChunkInfo = {
        sourceOrHash: 'console.log("chunk");',
        fileName: 'chunk.js',
        isEntry: false,
    };

    // Return what the runtime bootstrap injected by the plugin renders for `chunk`.
    const getInjectedBootstrap = (options: Partial<OptionsWithDefaults>) => {
        const arg = getGetPluginsArg(options);
        const plugins = getPlugins(arg);

        expect(plugins).toHaveLength(1);
        expect(plugins[0].name).toBe(PLUGIN_NAME);
        expect(arg.context.inject).toHaveBeenCalledTimes(1);
        expect(arg.context.inject).toHaveBeenCalledWith({
            type: 'code',
            position: InjectPosition.BEFORE,
            injectIntoAllChunks: true,
            value: expect.any(Function),
        });

        const [[injectedItem]] = jest.mocked(arg.context.inject).mock.calls;
        if (typeof injectedItem.value !== 'function') {
            throw new Error('Expected the runtime bootstrap to be a per-chunk value');
        }
        return injectedItem.value(chunk);
    };

    const cases: {
        description: string;
        options: Partial<OptionsWithDefaults>;
        expected: Pick<LiveDebuggerOptionsWithDefaults, 'service' | 'debugId'>;
    }[] = [
        {
            description: 'inject the runtime bootstrap when an empty config is provided',
            options: { liveDebugger: {} },
            expected: { service: undefined, debugId: false },
        },
        {
            description: 'not inject metadata.version',
            options: { liveDebugger: {}, metadata: { version: '1.0.0' } },
            expected: { service: undefined, debugId: false },
        },
        {
            description: 'not inject anything from metadata.name',
            options: { liveDebugger: {}, metadata: { name: 'my-build' } },
            expected: { service: undefined, debugId: false },
        },
        {
            description: 'inject the chunk debug ID when RUM debug IDs are enabled',
            options: {
                liveDebugger: {},
                rum: { sourceCodeContext: { debugId: true } },
            },
            expected: { service: undefined, debugId: true },
        },
        {
            description: 'inject the chunk debug ID but not metadata.version',
            options: {
                liveDebugger: {},
                metadata: { version: '1.0.0' },
                rum: { sourceCodeContext: { debugId: true } },
            },
            expected: { service: undefined, debugId: true },
        },
        {
            description: 'not inject the chunk debug ID when RUM uses service and version',
            options: {
                liveDebugger: {},
                rum: { sourceCodeContext: { service: 'checkout' } },
            },
            expected: { service: undefined, debugId: false },
        },
        {
            description: 'inject the service when metadata.service is provided',
            options: { liveDebugger: {}, metadata: { service: 'cart' } },
            expected: { service: 'cart', debugId: false },
        },
    ];

    test.each(cases)('should $description', ({ options, expected }) => {
        const injectedBootstrap = getInjectedBootstrap(options);
        const expectedBootstrap = getRuntimeBootstrap(expected)(chunk);

        expect(injectedBootstrap).toBe(expectedBootstrap);
    });
});

describe('helpers', () => {
    const code = 'function f() { return 1; }';

    const cases: {
        description: string;
        liveDebugger: LiveDebuggerOptions;
        // Whether each file ID gets instrumented.
        expected: Record<string, boolean>;
    }[] = [
        {
            description: 'keep the default exclude patterns when a pattern is added to them',
            liveDebugger: { exclude: [...helpers.exclude, /\/vendor\//] },
            expected: {
                '/project/src/app.ts': true,
                '/project/vendor/lib.ts': false,
                '/project/node_modules/dep/index.js': false,
            },
        },
        {
            description: 'drop the default exclude patterns when exclude replaces them',
            liveDebugger: { exclude: [/\/vendor\//] },
            expected: {
                '/project/src/app.ts': true,
                '/project/vendor/lib.ts': false,
                '/project/node_modules/dep/index.js': true,
            },
        },
        {
            description: 'keep the default file extensions when an extension is added to them',
            liveDebugger: { fileExtensions: [...helpers.fileExtensions, '.vue'] },
            expected: {
                '/project/src/App.vue': true,
                '/project/src/app.tsx': true,
            },
        },
        {
            description: 'drop the default file extensions when fileExtensions replaces them',
            liveDebugger: { fileExtensions: ['.vue'] },
            expected: {
                '/project/src/App.vue': true,
                '/project/src/app.tsx': false,
            },
        },
    ];

    test.each(cases)('should $description', ({ liveDebugger, expected }) => {
        const options = validateOptions({ liveDebugger }, getMockLogger());
        const handler = getHandler(options);
        const ids = Object.keys(expected);
        const results = ids.map((id) => [id, handler(code, id) !== null]);
        const instrumented = Object.fromEntries(results);

        expect(instrumented).toEqual(expected);
    });

    it('should not let consumers change the defaults', () => {
        expect(Object.isFrozen(helpers.exclude)).toBe(true);
        expect(Object.isFrozen(helpers.fileExtensions)).toBe(true);
    });
});

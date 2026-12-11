// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    WorkerStartupError,
    WorkerTerminatedError,
    acquireSharedWorkerPool,
    getTransformWorkerCount,
    resolveWorkerScript,
} from '@dd/core/helpers/workerPool';
import type { GetPlugins, GlobalContext, PluginOptions } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import remapping from '@jridgewell/remapping';
import type { SourceMapInput } from '@jridgewell/remapping';
import type { TransformResult, UnpluginBuildContext } from 'unplugin';

import { CONFIG_KEY, DEFAULT_EXCLUDE, DEFAULT_FILE_EXTENSIONS, PLUGIN_NAME } from './constants';
import { createFileExtensionPattern, createFileFilter } from './filter';
import { getRepositoryRoot } from './paths';
import { getRuntimeBootstrap } from './runtime-bootstrap';
import { getSymbolTablePlugin } from './symbol-table';
import type {
    InstrumentFileResult,
    LiveDebuggerWorkerInitData,
    LiveDebuggerWorkerTask,
} from './transform/instrumentFile';
import { instrumentFile } from './transform/instrumentFile';
import { targetSupportsOptionalChaining } from './transform/targetCompat';
import { HAS_FUNCTION_SYNTAX, containsUnsupportedImports } from './transform';
import type { LiveDebuggerOptions, LiveDebuggerOptionsWithDefaults } from './types';
import { validateOptions } from './validate';

const WORKER_FILENAME = 'live-debugger-worker.js';

export { CONFIG_KEY, PLUGIN_NAME };

const DD_LD_LIMIT = Number(process.env.DD_LD_LIMIT) || Infinity;

// Published as `helpers.liveDebugger`. Setting `exclude` or `fileExtensions`
// replaces that option's defaults, so consumers spread these to add to them instead.
export const helpers = {
    exclude: DEFAULT_EXCLUDE,
    fileExtensions: DEFAULT_FILE_EXTENSIONS,
};

// Export types for factory integration
export type types = {
    LiveDebuggerOptions: LiveDebuggerOptions;
};

export const getLiveDebuggerPlugin = (
    pluginOptions: LiveDebuggerOptionsWithDefaults,
    context: GlobalContext,
): PluginOptions => {
    const log = context.getLogger(PLUGIN_NAME);
    const shouldInstrumentFile = createFileFilter(pluginOptions);
    const fileExtensionPattern = createFileExtensionPattern(pluginOptions.fileExtensions);
    const nativeInclude = fileExtensionPattern ? [fileExtensionPattern] : pluginOptions.include;

    let instrumentedCount = 0;
    let failedCount = 0;
    let skippedByCommentCount = 0;
    let skippedFileCount = 0;
    let skippedUnsupportedCount = 0;
    let transformedFileCount = 0;
    let totalFunctions = 0;
    let totalFilesWithFunctions = 0;
    let repositoryRoot: string | undefined;
    let hasLoggedWorkerFallback = false;
    // Rollup's `moduleContext` option, normalized: the value of `this` at the top level of each
    // module. Only Rollup and Vite set it, as they warn about `this` there. Other bundlers can
    // treat a file Babel parses as a module, such as TypeScript with only type imports, as
    // CommonJS.
    let getModuleContext: ((id: string) => string) | undefined;
    const recordModuleContext = (inputOptions: ModuleContextOptions) => {
        // Defensive: a bundler that runs Rollup plugins may not provide it.
        getModuleContext =
            typeof inputOptions.moduleContext === 'function'
                ? inputOptions.moduleContext
                : undefined;
    };
    // Vite's dev server doesn't apply Rollup's options, and passes them to `buildStart` as given.
    let isViteBuild = false;
    // Whether the bundler target preserves ES2020 optional chaining (`?.`) without downleveling it.
    let supportsOptionalChaining = true;
    const symbolTable = getSymbolTablePlugin(pluginOptions, context, log, shouldInstrumentFile);
    const symbolTableHooks = symbolTable.hooks;

    const instrumentOptions: LiveDebuggerWorkerInitData = {
        honorSkipComments: pluginOptions.honorSkipComments,
        functionTypes: pluginOptions.functionTypes,
        namedOnly: pluginOptions.namedOnly,
        decorators: pluginOptions.decorators,
        exceptionReplay: pluginOptions.exceptionReplay,
    };

    // Looked up on the first transform, once the bundler has set the build root.
    const getFunctionIdRoot = () => {
        if (repositoryRoot === undefined) {
            repositoryRoot = getRepositoryRoot(context.buildRoot) ?? context.buildRoot;
        }
        return repositoryRoot;
    };

    const workerCount = Number.isFinite(DD_LD_LIMIT) ? 0 : getTransformWorkerCount();
    const resolvedWorker =
        workerCount > 0 ? resolveWorkerScript(__dirname, WORKER_FILENAME, __filename) : undefined;
    const workerPool = resolvedWorker
        ? acquireSharedWorkerPool<
              LiveDebuggerWorkerInitData,
              LiveDebuggerWorkerTask,
              InstrumentFileResult
          >(
              `live-debugger::${resolvedWorker.workerScriptPath}::${JSON.stringify(instrumentOptions)}::${workerCount}`,
              {
                  workerScriptPath: resolvedWorker.workerScriptPath,
                  pnpPath: resolvedWorker.pnpPath,
                  issuerPath: __filename,
                  initData: instrumentOptions,
                  size: workerCount,
              },
          )
        : undefined;

    const recordResult = (
        result: InstrumentFileResult,
        id: string,
        buildContext: UnpluginBuildContext,
    ): TransformResult => {
        instrumentedCount += result.instrumentedCount;
        totalFunctions += result.totalFunctions;
        failedCount += result.failedCount;
        skippedByCommentCount += result.skippedByCommentCount;
        skippedFileCount += result.skippedFileCount;
        skippedUnsupportedCount += result.skippedUnsupportedCount;

        if (result.totalFunctions > 0) {
            totalFilesWithFunctions++;
        }

        if (result.unchanged) {
            return null;
        }

        transformedFileCount++;

        if (result.mapComposeError) {
            log.error(`Failed to compose source map for ${id}: ${result.mapComposeError}`, {
                forward: true,
            });
        }

        const meta = symbolTable.keepReadableIds(buildContext, result.readableIds);

        // unplugin passes `meta` on to Rollup and Vite, though its type doesn't list it.
        const transformed = {
            code: result.code,
            map: result.map,
            meta,
        };
        return transformed;
    };

    const runInline = (
        task: LiveDebuggerWorkerTask,
        buildContext: UnpluginBuildContext,
    ): TransformResult => {
        try {
            const result = instrumentFile(task, instrumentOptions, remapping);
            return recordResult(result, task.filePath, buildContext);
        } catch (e) {
            log.error(`Instrumentation Error in ${task.filePath}: ${e}`, { forward: true });
            return null;
        }
    };

    return {
        name: PLUGIN_NAME,
        // Enforce when the plugin will be executed.
        // Not supported by Rollup and ESBuild.
        // https://vitejs.dev/guide/api-plugin.html#plugin-ordering
        enforce: 'post',
        transform: {
            filter: {
                id: {
                    include: nativeInclude,
                    exclude: pluginOptions.exclude,
                },
            },
            handler(code, id) {
                // Files left unchanged return null rather than `{ code }`: a
                // result without a map makes Rollup and Vite discard the
                // file's existing source map.

                // Enforce all file filters at runtime because unplugin's
                // native filter is not applied in bundler child compilations
                // (e.g., web worker bundles in rspack/webpack).
                if (!shouldInstrumentFile(id)) {
                    return null;
                }

                if (totalFilesWithFunctions >= DD_LD_LIMIT) {
                    return null;
                }

                const task: LiveDebuggerWorkerTask = {
                    code,
                    filePath: id,
                    repositoryRoot: getFunctionIdRoot(),
                    hasUndefinedTopLevelThis: getModuleContext?.(id) === 'undefined',
                    supportsOptionalChaining,
                    inputMap: getInputSourceMap(this),
                };

                // Keep the inline branch synchronous (`await`-free) so `DD_LD_LIMIT`
                // stays exact and non-worker builds pay zero Promise overhead.
                if (!workerPool || workerPool.isBroken) {
                    return runInline(task, this);
                }

                // Fast-path before worker serialization for files that cannot
                // be instrumented (e.g., barrels, JSON-like exports, unsupported imports).
                if (containsUnsupportedImports(code)) {
                    skippedFileCount++;
                    return null;
                }
                if (!HAS_FUNCTION_SYNTAX.test(code)) {
                    return null;
                }

                return workerPool
                    .run(task)
                    .then((result) => recordResult(result, id, this))
                    .catch((e) => {
                        if (e instanceof WorkerTerminatedError) {
                            return null;
                        }
                        if (e instanceof WorkerStartupError) {
                            if (!hasLoggedWorkerFallback) {
                                hasLoggedWorkerFallback = true;
                                log.warn(
                                    `Live Debugger worker failed to start; falling back to inline transforms: ${e.message}`,
                                );
                            }
                            return runInline(task, this);
                        }
                        log.error(`Instrumentation Error in ${id}: ${e}`, { forward: true });
                        return null;
                    });
            },
        },
        ...symbolTableHooks,
        esbuild: {
            ...symbolTableHooks.esbuild,
            setup(build) {
                const optionalChainSupported =
                    build.initialOptions.supported?.['optional-chain'] !== false;
                supportsOptionalChaining =
                    optionalChainSupported &&
                    targetSupportsOptionalChaining(build.initialOptions.target);
                return symbolTableHooks.esbuild?.setup?.(build);
            },
        },
        webpack(compiler) {
            supportsOptionalChaining =
                compiler.options.output?.environment?.optionalChaining !== false;
            // Webpack applies `output.environment` defaults (including browserslist targets) after
            // plugins are applied, before `environment`/`afterEnvironment` hooks fire.
            compiler.hooks.afterEnvironment.tap(PLUGIN_NAME, () => {
                supportsOptionalChaining =
                    compiler.options.output?.environment?.optionalChaining !== false;
            });
            symbolTableHooks.webpack?.(compiler);
        },
        rspack(compiler) {
            supportsOptionalChaining =
                compiler.options.output?.environment?.optionalChaining !== false;
            compiler.hooks.afterEnvironment.tap(PLUGIN_NAME, () => {
                supportsOptionalChaining =
                    compiler.options.output?.environment?.optionalChaining !== false;
            });
            symbolTableHooks.rspack?.(compiler);
        },
        // `buildStart` gets the input options after every plugin's `options` hook has run.
        rollup: {
            ...symbolTableHooks.rollup,
            buildStart(inputOptions) {
                recordModuleContext(inputOptions);
                return callHook(symbolTableHooks.rollup?.buildStart, this, [inputOptions]);
            },
        },
        vite: {
            ...symbolTableHooks.vite,
            configResolved(config) {
                isViteBuild = config.command === 'build';
                const esbuildOptionalChainSupported =
                    config.esbuild === false ||
                    config.esbuild?.supported?.['optional-chain'] !== false;
                supportsOptionalChaining =
                    esbuildOptionalChainSupported &&
                    targetSupportsOptionalChaining(config.build?.target);
                return callHook(symbolTableHooks.vite?.configResolved, this, [config]);
            },
            buildStart(inputOptions) {
                if (isViteBuild) {
                    recordModuleContext(inputOptions);
                } else {
                    // A dev server can reuse the plugin after a build.
                    getModuleContext = undefined;
                }
                return callHook(symbolTableHooks.vite?.buildStart, this, [inputOptions]);
            },
        },
        buildEnd: async () => {
            if (workerPool) {
                await workerPool.release();
            }
            if (totalFunctions > 0) {
                log.info(
                    `Live Debugger: ${instrumentedCount}/${totalFunctions} functions instrumented across ${transformedFileCount}/${totalFilesWithFunctions} files`,
                    {
                        forward: true,
                        context: {
                            failedCount,
                            skippedByCommentCount,
                            skippedFileCount,
                            skippedUnsupportedCount,
                            totalFilesWithFunctions,
                            instrumentedCount,
                            totalFunctions,
                            transformedFileCount,
                        },
                    },
                );
            }
        },
    };
};

export const getPlugins: GetPlugins = ({ options, context }) => {
    const log = context.getLogger(PLUGIN_NAME);
    const validatedOptions = validateOptions(options, log);

    // Inject the build metadata the Datadog Browser Debugger SDK reads.
    // Instrumented code doesn't need a stub for the SDK's runtime globals:
    // it only calls them once the SDK has defined them.
    context.inject({
        type: 'code',
        position: InjectPosition.BEFORE,
        injectIntoAllChunks: true,
        value: getRuntimeBootstrap(validatedOptions),
    });

    return [getLiveDebuggerPlugin(validatedOptions, context)];
};

// The part of Rollup's normalized input options that gives each module's top-level `this`.
// It's `'undefined'` unless the `context` or `moduleContext` option sets it.
type ModuleContextOptions = {
    moduleContext: (id: string) => string;
};

type Hook<This, Args extends unknown[], Result> = (this: This, ...args: Args) => Result;

/**
 * Call a bundler hook, which may be a function or an object with a handler.
 */
function callHook<This, Args extends unknown[], Result>(
    hook: Hook<This, Args, Result> | { handler: Hook<This, Args, Result> } | undefined,
    thisArg: This,
    args: Args,
): Result | undefined {
    if (typeof hook === 'function') {
        return hook.apply(thisArg, args);
    }
    return hook?.handler.apply(thisArg, args);
}

/**
 * Return the source map produced by the previous loader, if any.
 */
function getInputSourceMap(ctx: UnpluginBuildContext): SourceMapInput | undefined {
    const native = ctx.getNativeBuildContext?.();
    return (native as { inputSourceMap?: SourceMapInput })?.inputSourceMap;
}

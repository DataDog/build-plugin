// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { GetPlugins, GlobalContext, PluginOptions } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import remapping from '@jridgewell/remapping';
import type { SourceMapInput } from '@jridgewell/remapping';
import type { SourceMap } from 'magic-string';
import type { SourceMapCompact, UnpluginBuildContext } from 'unplugin';

import { CONFIG_KEY, DEFAULT_EXCLUDE, DEFAULT_FILE_EXTENSIONS, PLUGIN_NAME } from './constants';
import { createFileExtensionPattern, createFileFilter } from './filter';
import { getRepositoryRoot } from './paths';
import { getRuntimeBootstrap } from './runtime-bootstrap';
import { getSymbolTablePlugin } from './symbol-table';
import { transformCode } from './transform';
import type { LiveDebuggerOptions, LiveDebuggerOptionsWithDefaults } from './types';
import { validateOptions } from './validate';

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
    const symbolTable = getSymbolTablePlugin(pluginOptions, context, log, shouldInstrumentFile);
    const symbolTableHooks = symbolTable.hooks;

    // Looked up on the first transform, once the bundler has set the build root.
    const getFunctionIdRoot = () => {
        if (repositoryRoot === undefined) {
            repositoryRoot = getRepositoryRoot(context.buildRoot) ?? context.buildRoot;
        }
        return repositoryRoot;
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

                try {
                    const functionIdRoot = getFunctionIdRoot();
                    const moduleContext = getModuleContext?.(id);
                    const result = transformCode({
                        code,
                        filePath: id,
                        repositoryRoot: functionIdRoot,
                        honorSkipComments: pluginOptions.honorSkipComments,
                        functionTypes: pluginOptions.functionTypes,
                        namedOnly: pluginOptions.namedOnly,
                        decorators: pluginOptions.decorators,
                        exceptionReplay: pluginOptions.exceptionReplay,
                        hasUndefinedTopLevelThis: moduleContext === 'undefined',
                    });

                    instrumentedCount += result.instrumentedCount;
                    totalFunctions += result.totalFunctions;
                    failedCount += result.failedCount;
                    skippedByCommentCount += result.skippedByCommentCount;
                    skippedFileCount += result.skippedFileCount;
                    skippedUnsupportedCount += result.skippedUnsupportedCount;

                    if (result.totalFunctions > 0) {
                        totalFilesWithFunctions++;
                    }

                    if (result.instrumentedCount === 0) {
                        return null;
                    }

                    transformedFileCount++;

                    const inputMap = getInputSourceMap(this);
                    const composedMap =
                        result.map && inputMap
                            ? composeWithInputMap(result.map, inputMap, id, log)
                            : result.map;
                    const meta = symbolTable.keepReadableIds(this, result.readableIds);

                    // unplugin passes `meta` on to Rollup and Vite, though its type doesn't list it.
                    const transformed = {
                        code: result.code,
                        map: composedMap,
                        meta,
                    };
                    return transformed;
                } catch (e) {
                    log.error(`Instrumentation Error in ${id}: ${e}`, { forward: true });
                    return null;
                }
            },
        },
        ...symbolTableHooks,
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
        buildEnd: () => {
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

/**
 * Compose a local source map with the previous loader's source map. The result maps instrumented
 * output directly back to original source coordinates.
 */
function composeWithInputMap(
    instrumentMap: SourceMap,
    inputMap: SourceMapInput,
    id: string,
    log: ReturnType<GlobalContext['getLogger']>,
): SourceMapCompact | SourceMap {
    try {
        return remapping(instrumentMap as unknown as SourceMapInput, (_file, ctx) =>
            ctx.depth === 1 ? inputMap : null,
        ) as unknown as SourceMapCompact;
    } catch (e) {
        log.error(`Failed to compose source map for ${id}: ${e}`, { forward: true });
        return instrumentMap;
    }
}

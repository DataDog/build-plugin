// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName, PluginOptions } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import { PLUGIN_NAME, READABLE_FUNCTION_IDS_KEY } from '../constants';
import type { ReadableFunctionIds } from '../transform/functionId';

// The `meta` that a transform returns to Rollup and Vite for a module.
export type ReadableIdsMeta = { [READABLE_FUNCTION_IDS_KEY]: ReadableFunctionIds };

// A module's `buildInfo` or `meta`, where it keeps its readable IDs.
type ModuleData = Record<string, unknown>;

// What the hooks need from a webpack or Rspack module.
type CompilationModule = { resource?: string; buildInfo?: ModuleData };

// What the hooks need from Rollup's and Vite's plugin context.
type ModuleGraph = {
    getModuleIds: () => IterableIterator<string>;
    getModuleInfo: (moduleId: string) => { meta: ModuleData } | null;
};

declare global {
    // See `viteWorkerReadableIds`.
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerReadableIds: Map<string, string> | undefined;
}

/**
 * The readable IDs of the worker builds that Vite runs within other builds of the process. Vite
 * builds each worker with its own plugin instance, which may not upload symbols, and adds the
 * worker's code to the output of the build that imports it, whose symbols must name the worker's
 * functions. A function ID always stands for the same readable ID, so builds can't disagree. It's
 * a global, so the page's and the worker's plugins share it even when they load different builds
 * of the package, such as its ESM and CommonJS builds.
 */
global.datadogLiveDebuggerViteWorkerReadableIds ??= new Map<string, string>();
export const viteWorkerReadableIds = global.datadogLiveDebuggerViteWorkerReadableIds;

type ReadableIdStoreArgs = {
    bundlerName: BundlerName;
    // Whether this build needs the symbol table, so the readable IDs.
    isTableNeeded: () => boolean;
    // Whether this is a one-off worker build that Vite runs within another build.
    isViteWorkerBuild: () => boolean;
    // Whether the transform instruments the module with this ID, so the module may keep some.
    isInstrumented: (moduleId: string) => boolean;
};

export type ReadableIdStore = {
    hooks: Required<Pick<PluginOptions, 'webpack' | 'rspack' | 'rollup' | 'vite'>>;
    // Keep a module's readable IDs where the bundler caches them with the module's code, and
    // return the `meta` that the transform must return to Rollup and Vite.
    keep: (
        buildContext: UnpluginBuildContext,
        readableIds: ReadableFunctionIds,
    ) => ReadableIdsMeta | undefined;
    // The readable ID of each function ID that the build's modules kept.
    getReadableIds: () => ReadonlyMap<string, string>;
};

// The `buildInfo` of the module that a webpack or Rspack loader is building.
const getLoaderBuildInfo = (buildContext: UnpluginBuildContext): ModuleData | undefined => {
    const nativeContext = buildContext.getNativeBuildContext?.();
    if (nativeContext?.framework !== 'webpack' && nativeContext?.framework !== 'rspack') {
        return undefined;
    }

    // Loaders only reach the module they build through `_module`, which both bundlers support.
    // eslint-disable-next-line no-underscore-dangle
    return nativeContext.loaderContext?._module?.buildInfo;
};

// Add the readable IDs that a module kept. Cached data comes from outside, so check its shape.
const addReadableIds = (target: Map<string, string>, readableIds: unknown) => {
    if (typeof readableIds !== 'object' || readableIds === null) {
        return;
    }

    for (const [functionId, readableId] of Object.entries(readableIds)) {
        if (typeof readableId === 'string') {
            target.set(functionId, readableId);
        }
    }
};

/**
 * Keep the readable IDs of each module's function IDs where the bundler caches the module, and
 * collect them back at the end of the build, so the symbol table can name the functions of modules
 * that come from a cache:
 *
 * - webpack and Rspack keep them in the module's `buildInfo`, which their persistent caches store.
 *   Every compilation reports its modules once they're built, including child compilations, such
 *   as those of html-webpack-plugin or worker-loader.
 * - Rollup and Vite keep them in the module's `meta`, which Rollup's `cache` stores. They're
 *   collected when the bundle is generated: a `buildEnd` hook for these bundlers would replace the
 *   plugin's own. Vite's worker builds also share them with the build they run in.
 * - esbuild has no persistent cache, and its transforms have no module to keep them with, so they
 *   go straight to memory.
 *
 * Modules keep them even in builds that don't need the symbol table, because a later build can
 * reuse their cache. Only builds that need it collect them.
 */
export const createReadableIdStore = ({
    bundlerName,
    isTableNeeded,
    isViteWorkerBuild,
    isInstrumented,
}: ReadableIdStoreArgs): ReadableIdStore => {
    const collectedReadableIds = new Map<string, string>();

    // Runs for each output, which collects the same modules again, and for each Vite environment,
    // which has its own. A Vite worker build collects for the build it runs in, whether or not it
    // needs the table itself.
    const collectGraphModules = (moduleGraph: ModuleGraph) => {
        const isWorkerBuild = isViteWorkerBuild();
        if (!isWorkerBuild && !isTableNeeded()) {
            return;
        }

        const target = isWorkerBuild ? viteWorkerReadableIds : collectedReadableIds;
        for (const moduleId of moduleGraph.getModuleIds()) {
            const moduleInfo = moduleGraph.getModuleInfo(moduleId);
            addReadableIds(target, moduleInfo?.meta[READABLE_FUNCTION_IDS_KEY]);
        }
    };

    // On Rspack, reading the `buildInfo` of a module from the persistent cache costs about 35 µs,
    // so only modules that the transform instruments are read. On webpack, it's a plain property.
    // The filter sees the module's own resource, not one that an earlier loader changed.
    const mayKeepReadableIds = (module: CompilationModule) =>
        bundlerName !== 'rspack' ||
        (module.resource !== undefined && isInstrumented(module.resource));

    const collectCompilationModules = (modules: Iterable<CompilationModule>) => {
        for (const module of modules) {
            if (mayKeepReadableIds(module)) {
                addReadableIds(collectedReadableIds, module.buildInfo?.[READABLE_FUNCTION_IDS_KEY]);
            }
        }
    };

    return {
        hooks: {
            // Both bundlers set `watchMode` before the first compilation, so builds that don't
            // need the table don't tap `finishModules`, which costs Rspack a pass over the modules.
            webpack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    if (isTableNeeded()) {
                        compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                    }
                });
            },
            rspack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    if (isTableNeeded()) {
                        compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                    }
                });
            },
            rollup: {
                generateBundle() {
                    collectGraphModules(this);
                },
            },
            vite: {
                generateBundle() {
                    collectGraphModules(this);
                },
            },
        },
        keep(buildContext, readableIds) {
            if (bundlerName === 'rollup' || bundlerName === 'vite') {
                return { [READABLE_FUNCTION_IDS_KEY]: readableIds };
            }

            const buildInfo = getLoaderBuildInfo(buildContext);
            if (buildInfo) {
                buildInfo[READABLE_FUNCTION_IDS_KEY] = readableIds;
            } else if (isTableNeeded()) {
                addReadableIds(collectedReadableIds, readableIds);
            }
            return undefined;
        },
        getReadableIds() {
            if (bundlerName === 'vite') {
                for (const [functionId, readableId] of viteWorkerReadableIds) {
                    collectedReadableIds.set(functionId, readableId);
                }
            }
            return collectedReadableIds;
        },
    };
};

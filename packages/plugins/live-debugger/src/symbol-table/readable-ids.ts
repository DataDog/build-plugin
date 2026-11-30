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

// What the hooks need from Rollup's and Vite's plugin context.
type ModuleGraph = {
    getModuleIds: () => IterableIterator<string>;
    getModuleInfo: (moduleId: string) => { meta: ModuleData } | null;
};

type ReadableIdStoreArgs = {
    bundlerName: BundlerName;
    // Whether this build needs the symbol table, so the readable IDs.
    isTableNeeded: () => boolean;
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

/**
 * Keep the readable IDs of each module's function IDs where the bundler caches the module, and
 * collect them back at the end of the build, so the symbol table can name the functions of modules
 * that come from a cache:
 *
 * - webpack and Rspack keep them in the module's `buildInfo`, which their persistent caches store.
 *   Every compilation, including child compilations such as workers, reports its modules once
 *   they're built.
 * - Rollup and Vite keep them in the module's `meta`, which Rollup's `cache` stores.
 * - esbuild has no persistent cache, and its transforms have no module to keep them with, so they
 *   go straight to memory.
 *
 * Modules keep them even in builds that don't need the symbol table, because a later build can
 * reuse their cache. Only builds that need it collect them.
 */
export const createReadableIdStore = ({
    bundlerName,
    isTableNeeded,
}: ReadableIdStoreArgs): ReadableIdStore => {
    const readableIdsByFunctionId = new Map<string, string>();

    // Add the readable IDs that a module kept. Cached data comes from outside, so check its shape.
    const addReadableIds = (readableIds: unknown) => {
        if (typeof readableIds !== 'object' || readableIds === null) {
            return;
        }

        for (const [functionId, readableId] of Object.entries(readableIds)) {
            if (typeof readableId === 'string') {
                readableIdsByFunctionId.set(functionId, readableId);
            }
        }
    };

    const collectGraphModules = (moduleGraph: ModuleGraph) => {
        if (!isTableNeeded()) {
            return;
        }

        for (const moduleId of moduleGraph.getModuleIds()) {
            const moduleInfo = moduleGraph.getModuleInfo(moduleId);
            addReadableIds(moduleInfo?.meta[READABLE_FUNCTION_IDS_KEY]);
        }
    };

    const collectCompilationModules = (modules: Iterable<{ buildInfo?: ModuleData }>) => {
        if (!isTableNeeded()) {
            return;
        }

        for (const module of modules) {
            addReadableIds(module.buildInfo?.[READABLE_FUNCTION_IDS_KEY]);
        }
    };

    return {
        hooks: {
            webpack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                });
            },
            rspack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                });
            },
            rollup: {
                buildEnd() {
                    collectGraphModules(this);
                },
            },
            vite: {
                buildEnd() {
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
                addReadableIds(readableIds);
            }
            return undefined;
        },
        getReadableIds: () => readableIdsByFunctionId,
    };
};

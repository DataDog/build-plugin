// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { rm } from '@dd/core/helpers/fs';
import type { Logger } from '@dd/core/types';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import type { Plugin, build } from 'vite';

import { TRIGGERS_MODULE, WITH_TRIGGERS } from '../backend/ast-parsing/extract-triggers';
import type { RunBackendStaticChecks } from '../backend/ast-parsing/run-backend-static-checks';
import { mergeAllowedConnectionIds } from '../backend/connection-ids';
import { encodeQueryName } from '../backend/encodeQueryName';
import type {
    BackendFunction,
    BuiltBackendFunction,
    ConnectionLabelCallSite,
} from '../backend/types';
import { generateVirtualEntryContent } from '../backend/virtual-entry';

import { createBackendConnectionIdCollector } from './backend-connection-id-collector';
import { normalizeViteModuleId } from './backend-module-graph-collector';
import { createBackendStaticChecksPlugin } from './backend-static-checks-plugin';
import { getBaseBackendBuildConfig } from './build-config';
import { loadConnectionLabelsHelper } from './connection-labels-helper';

const VIRTUAL_PREFIX = '\0dd-backend:';
export const BACKEND_OUT_DIR_PREFIX = 'dd-apps-backend-';
// A triggered function's script is copied inline into its workflow step, which caps it.
const MAX_TRIGGERED_SCRIPT_BYTES = 1024 * 1024;

/**
 * Configs are only read from the function's own `.backend.*` file, so its build fails when any
 * other module it bundles, `node_modules` and other `.backend.*` files included, imports the
 * triggers module.
 */
function triggersImportGuard(entryPath: string): Plugin {
    return {
        name: 'dd-backend-triggers-guard',
        enforce: 'pre',
        resolveId(source, importer) {
            if (
                source === TRIGGERS_MODULE &&
                importer &&
                normalizeViteModuleId(importer) !== entryPath
            ) {
                this.error(
                    `${WITH_TRIGGERS}() in ${normalizeViteModuleId(importer)}: call it in the .backend file that exports the function. The build only reads configs there, so this schedule would be dropped.`,
                );
            }
            return null;
        },
    };
}

/**
 * Build all backend functions using a separate vite.build() call.
 * Produces one standalone JS file per function in a temp directory.
 *
 * Each bundle filename is the encoded query name (`{hash(path)}.{name}.js`)
 * for the flat backend/ directory in the ZIP.
 */
export async function buildBackendFunctions(
    viteBuild: typeof build,
    functions: BackendFunction[],
    buildRoot: string,
    log: Logger,
    runStaticChecks: RunBackendStaticChecks,
    configuredAllowedConnectionIds: string[] = [],
): Promise<{ outDir: string; outputs: Map<string, string>; functions: BuiltBackendFunction[] }> {
    const tmpRoot = tmpdir();
    const outDirPrefix = path.join(tmpRoot, BACKEND_OUT_DIR_PREFIX);
    const outDir = await mkdtemp(outDirPrefix);
    const outputs = new Map<string, string>();
    const allowedConnectionIdsByEntryPath = new Map<string, string[]>();
    const connectionLabelsByEntryPath = new Map<string, ConnectionLabelCallSite[]>();

    const hasConfiguredCredentials = configuredAllowedConnectionIds.length > 0;
    const runChecksForBuild: RunBackendStaticChecks = (ast, filePath, scopeAnalysis) => {
        runStaticChecks(ast, filePath, scopeAnalysis, hasConfiguredCredentials);
    };

    log.debug(`Building ${functions.length} backend function(s) via vite.build()`);
    try {
        const connectionLabelsLoad = await loadConnectionLabelsHelper(buildRoot);
        // Build each function individually so that each output is a single self-contained JS file.
        for (const func of functions) {
            const bundleName = encodeQueryName(func);
            const virtualId = `${VIRTUAL_PREFIX}${bundleName}`;
            const virtualContent = generateVirtualEntryContent(
                func.name,
                func.absolutePath,
                buildRoot,
                connectionLabelsLoad.helper !== undefined,
            );
            const connectionIdCollector = createBackendConnectionIdCollector(
                func.absolutePath,
                buildRoot,
                connectionLabelsLoad.labelRule,
            );

            const staticChecksPlugin = createBackendStaticChecksPlugin(
                buildRoot,
                runChecksForBuild,
                connectionIdCollector.getModuleRecords,
            );
            const baseConfig = getBaseBackendBuildConfig(
                buildRoot,
                { [virtualId]: virtualContent },
                [
                    connectionIdCollector.plugin,
                    staticChecksPlugin,
                    triggersImportGuard(func.absolutePath),
                ],
            );

            // eslint-disable-next-line no-await-in-loop
            const result = await viteBuild({
                ...baseConfig,
                build: {
                    ...baseConfig.build,
                    write: true,
                    outDir,
                    emptyOutDir: false,
                    rollupOptions: {
                        ...baseConfig.build.rollupOptions,
                        input: { [bundleName]: virtualId },
                        output: {
                            ...baseConfig.build.rollupOptions.output,
                            entryFileNames: '[name].js',
                        },
                    },
                },
            });

            const output = Array.isArray(result) ? result[0] : result;

            if ('output' in output) {
                for (const chunk of output.output) {
                    if (chunk.type !== 'chunk' || !chunk.isEntry) {
                        continue;
                    }
                    const scriptBytes = func.triggerConfig ? Buffer.byteLength(chunk.code) : 0;
                    if (scriptBytes > MAX_TRIGGERED_SCRIPT_BYTES) {
                        throw new Error(
                            `Backend function "${func.name}" in ${func.absolutePath} has triggers, so its bundled script must be at most 1 MiB, but it is ${scriptBytes} bytes.`,
                        );
                    }
                    const absolutePath = path.resolve(outDir, chunk.fileName);
                    outputs.set(bundleName, absolutePath);
                    log.debug(`Backend function "${bundleName}" output: ${absolutePath}`);
                }
            }

            const { connectionIds, connectionLabels } = connectionIdCollector.getConnections();
            allowedConnectionIdsByEntryPath.set(func.absolutePath, connectionIds);
            connectionLabelsByEntryPath.set(func.absolutePath, connectionLabels);
        }
    } catch (error) {
        // A rejected build throws before outDir is returned, so the caller's success-path cleanup never runs — clean it up here. Cleanup failure is only logged so it can't mask the real build error.
        try {
            await rm(outDir);
        } catch (cleanupError) {
            log.warn(`Failed to clean up temp output directory "${outDir}": ${cleanupError}`);
        }
        throw error;
    }

    return {
        outDir,
        outputs,
        functions: functions.map((func) => {
            const discoveredIds = allowedConnectionIdsByEntryPath.get(func.absolutePath) ?? [];
            const allowedConnectionIds = mergeAllowedConnectionIds(
                configuredAllowedConnectionIds,
                discoveredIds,
            );
            return {
                ...func,
                allowedConnectionIds,
                connectionLabels: connectionLabelsByEntryPath.get(func.absolutePath) ?? [],
            };
        }),
    };
}

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputJson, readFile } from '@dd/core/helpers/fs';
import type { BuildReport, GlobalContext, Logger, Output, PluginOptions } from '@dd/core/types';
import path from 'path';

import { SYMBOL_TABLE_MAX_PART_BYTES, SYMBOL_TABLE_PATH_ENV } from '../constants';
import { getRepositoryRoot } from '../paths';
import { isInsideDirectory } from '../transform/functionIdPath';
import type { LiveDebuggerOptionsWithDefaults } from '../types';

import { createBuildModeTracker } from './build-mode';
import { loadSourceMap, locateFunctions } from './locate';
import { createReadableIdStore } from './readable-ids';
import type { ReadableIdStore } from './readable-ids';
import { readChunkDebugId, scanChunk } from './scan';
import type { SymbolTablePayload } from './serialize';
import { serializeSymbolTable } from './serialize';
import { buildSymbolTable } from './table';
import type { ChunkFunction, ChunkFunctions, SymbolTable } from './types';
import { uploadSymbolTable } from './upload';

const LOG_PREFIX = 'Live Debugger symbols';
const JS_OUTPUT_TYPES = new Set(['js', 'mjs', 'cjs']);

type GenerateSymbolTableArgs = {
    outputs: Output[];
    buildRoot: string;
    // The readable ID of each function ID that the build's modules kept.
    readableIds: ReadonlyMap<string, string>;
    log: Logger;
};

const getFirst = (values: Set<string>) => values.values().next().value;

const byFilepath = (a: Output, b: Output) => {
    if (a.filepath === b.filepath) {
        return 0;
    }
    return a.filepath < b.filepath ? -1 : 1;
};

/**
 * List the instrumented functions that ship in the build's output, with their path relative to
 * the repository root and their original line range.
 */
export const generateSymbolTable = async ({
    outputs,
    buildRoot,
    readableIds,
    log,
}: GenerateSymbolTableArgs): Promise<SymbolTable | undefined> => {
    // Outside a git repository, readable ID paths are relative to the build root instead.
    const repositoryRoot = getRepositoryRoot(buildRoot);
    if (!repositoryRoot) {
        log.warn(`Skipping ${LOG_PREFIX}: the build root isn't in a git repository.`);
        return undefined;
    }

    const chunkOutputs = outputs.filter((output) => JS_OUTPUT_TYPES.has(output.type));
    chunkOutputs.sort(byFilepath);

    const chunks: ChunkFunctions[] = [];
    let chunksWithoutSourceMap = 0;
    let unpairedChunks = 0;
    let chunksWithoutDebugId = 0;

    // One chunk at a time, so at most one source map is in memory.
    for (const output of chunkOutputs) {
        // eslint-disable-next-line no-await-in-loop
        const code = await readFile(output.filepath);
        const scan = scanChunk(code);
        const debugId = readChunkDebugId(code);
        let functions: ChunkFunction[] = [];

        if (scan.functions.length > 0) {
            // eslint-disable-next-line no-await-in-loop
            const traceMap = await loadSourceMap(output.filepath, code);
            functions = locateFunctions(code, scan, traceMap);
            chunksWithoutSourceMap += Number(!traceMap);
            unpairedChunks += Number(!scan.paired);
            chunksWithoutDebugId += Number(!debugId);
        }

        chunks.push({ filepath: output.filepath, debugId, functions });
    }

    const { table, outsideModulePaths, unnamedFunctionIds, invalidReadableIds } = buildSymbolTable(
        chunks,
        readableIds,
    );

    if (chunksWithoutSourceMap > 0) {
        log.warn(
            `${LOG_PREFIX}: ${chunksWithoutSourceMap} chunk(s) have no source map, so their functions have no line numbers.`,
        );
    }
    if (unpairedChunks > 0) {
        log.warn(
            `${LOG_PREFIX}: the instrumentation markers of ${unpairedChunks} chunk(s) don't pair up, so their functions have no line numbers.`,
        );
    }
    if (chunksWithoutDebugId > 0) {
        log.warn(
            `${LOG_PREFIX}: ${chunksWithoutDebugId} chunk(s) have no debug ID, so chunk debug IDs are left out. Enable "rum.sourceCodeContext.debugId" to include them.`,
        );
    }
    if (outsideModulePaths.size > 0) {
        const exampleModulePath = getFirst(outsideModulePaths);
        log.warn(
            `${LOG_PREFIX}: left out the functions of ${outsideModulePaths.size} file(s) outside the git repository, such as "${exampleModulePath}".`,
        );
    }
    if (unnamedFunctionIds.size > 0) {
        log.warn(
            `${LOG_PREFIX}: left out ${unnamedFunctionIds.size} function(s) whose name the build didn't keep, for instance because a bundler cache dropped it.`,
        );
    }
    if (invalidReadableIds.size > 0) {
        const exampleReadableId = getFirst(invalidReadableIds);
        log.warn(
            `${LOG_PREFIX}: left out ${invalidReadableIds.size} function(s) with an unexpected ID, such as "${exampleReadableId}".`,
        );
    }

    return table;
};

// Write the opt-in debug dump. It must never end up in the deployed output.
export const writeSymbolTable = async (
    payload: SymbolTablePayload,
    dumpPath: string,
    outDir: string,
    log: Logger,
) => {
    const absoluteDumpPath = path.resolve(dumpPath);
    if (isInsideDirectory(absoluteDumpPath, outDir)) {
        log.warn(
            `${LOG_PREFIX}: not writing them to "${absoluteDumpPath}", because that's inside the output directory.`,
        );
        return;
    }

    await outputJson(absoluteDumpPath, payload);
    log.info(`${LOG_PREFIX}: wrote ${payload.scopes.length} file(s) to "${absoluteDumpPath}".`);
};

type UploadSettings = {
    apiKey: string;
    site: string;
    service: string;
    version: string;
};

type UploadSetup = { settings: UploadSettings } | { skipReason: string };

// What the upload needs from the configuration. Git data is only known later in the build.
export const getUploadSetup = (
    pluginOptions: LiveDebuggerOptionsWithDefaults,
    context: GlobalContext,
): UploadSetup => {
    const { apiKey, site } = context.auth;
    const { service, version, enableGit } = pluginOptions;

    if (!apiKey) {
        return { skipReason: 'no API key is configured' };
    }
    if (!service) {
        return {
            skipReason: 'no service is configured. Set "metadata.service"',
        };
    }
    if (!version) {
        return { skipReason: 'no version is configured. Set "metadata.version"' };
    }
    if (!enableGit) {
        return { skipReason: 'git is disabled with "enableGit: false"' };
    }

    return { settings: { apiKey, site, service, version } };
};

export type SymbolTablePlugin = {
    hooks: Partial<PluginOptions>;
    // Keep a module's readable IDs for the symbol table; see `createReadableIdStore`.
    keepReadableIds: ReadableIdStore['keep'];
};

/**
 * Hooks that generate the symbol table after one-off builds and upload it to SymDB. Live Debugger
 * needs the table to create probes, so the upload is on by default. When the table can't be
 * uploaded, it's only generated for the opt-in debug dump, so other builds don't do any extra work.
 * The table never fails the build.
 */
export const getSymbolTablePlugin = (
    pluginOptions: LiveDebuggerOptionsWithDefaults,
    context: GlobalContext,
    log: Logger,
    // Whether the transform instruments the module with this ID.
    isInstrumented: (moduleId: string) => boolean,
): SymbolTablePlugin => {
    const dumpPath = process.env[SYMBOL_TABLE_PATH_ENV];
    const uploadSetup = getUploadSetup(pluginOptions, context);
    const buildMode = createBuildModeTracker();
    // Vite's worker builds have no output of their own: the build they run in emits their code and
    // uploads their symbols.
    const isTableBuild = () => buildMode.isOneOffBuild() && !buildMode.isViteWorker();
    const readableIdStore = createReadableIdStore({
        bundlerName: context.bundler.name,
        isTableNeeded: () => isTableBuild() && ('settings' in uploadSetup || Boolean(dumpPath)),
        isViteWorkerBuild: () => buildMode.isOneOffBuild() && buildMode.isViteWorker(),
        isInstrumented,
    });

    const upload = async (
        payload: SymbolTablePayload,
        functionCount: number,
        settings: UploadSettings,
    ) => {
        // The git plugin collects git data while the build runs.
        await context.gitReady;
        const repositoryData = context.git;
        if (!repositoryData) {
            log.warn(
                `Not uploading ${LOG_PREFIX}: no git repository data, for instance because the repository has no remote.`,
            );
            return;
        }

        const timer = log.time('upload symbols');
        try {
            await uploadSymbolTable(
                payload,
                {
                    ...settings,
                    repositoryUrl: repositoryData.remote,
                    commitSha: repositoryData.hash,
                    bundlerName: context.bundler.name,
                    pluginVersion: context.version,
                },
                SYMBOL_TABLE_MAX_PART_BYTES,
                log,
            );
            log.info(
                `${LOG_PREFIX}: uploaded ${functionCount} function(s) from ${payload.scopes.length} file(s).`,
            );
        } catch (error) {
            log.warn(`Could not upload ${LOG_PREFIX}: ${error}`);
        } finally {
            timer.end();
        }
    };

    const handleSymbolTable = async (report: BuildReport) => {
        // Wait for the injection plugin to finish rewriting esbuild's output.
        await context.artifactsReady;

        const timer = log.time('collect symbols');
        let table: SymbolTable | undefined;
        let payload: SymbolTablePayload | undefined;
        const collectedReadableIds = readableIdStore.getReadableIds();
        try {
            table = await generateSymbolTable({
                outputs: report.outputs ?? [],
                buildRoot: context.buildRoot,
                readableIds: collectedReadableIds,
                log,
            });
            payload = table && serializeSymbolTable(table, pluginOptions.version);
        } catch (error) {
            log.warn(`Could not collect ${LOG_PREFIX}: ${error}`);
        } finally {
            timer.end();
        }

        if (!table || !payload) {
            return;
        }

        if (dumpPath) {
            try {
                await writeSymbolTable(payload, dumpPath, context.bundler.outDir, log);
            } catch (error) {
                log.warn(`Could not write ${LOG_PREFIX}: ${error}`);
            }
        }

        if ('settings' in uploadSetup) {
            await upload(payload, table.entries.length, uploadSetup.settings);
        }
    };

    const hooks: Partial<PluginOptions> = {
        esbuild: buildMode.hooks.esbuild,
        webpack(compiler) {
            buildMode.hooks.webpack?.(compiler);
            readableIdStore.hooks.webpack(compiler);
        },
        rspack(compiler) {
            buildMode.hooks.rspack?.(compiler);
            readableIdStore.hooks.rspack(compiler);
        },
        rollup: { ...buildMode.hooks.rollup, ...readableIdStore.hooks.rollup },
        vite: { ...buildMode.hooks.vite, ...readableIdStore.hooks.vite },
        async buildReport(report) {
            // A plugin instance that a Vite build shares with its workers also reports their builds.
            if (!isTableBuild() || !buildMode.hasWrittenOutput()) {
                return;
            }

            if ('skipReason' in uploadSetup) {
                log.warn(`Not uploading ${LOG_PREFIX}: ${uploadSetup.skipReason}.`);
                if (!dumpPath) {
                    return;
                }
            }

            // Let the bundler finish while the output or the git data is still in progress.
            const handling = handleSymbolTable(report);
            if (context.artifactsPending || context.gitPending) {
                context.queue(handling);
                return;
            }
            await handling;
        },
    };

    return { hooks, keepReadableIds: readableIdStore.keep };
};

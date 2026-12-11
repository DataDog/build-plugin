// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getDDEnvValue } from '@dd/core/helpers/env';
import { getFile } from '@dd/core/helpers/fs';
import {
    createRequestData,
    doRequest,
    getOriginHeaders,
    NB_RETRIES,
    type RequestData,
} from '@dd/core/helpers/request';
import { formatDuration, prettyObject } from '@dd/core/helpers/strings';
import type { Logger, Metric, RepositoryData } from '@dd/core/types';
import chalk from 'chalk';
import PQueue from 'p-queue';

import type {
    DebugIdSourcemapsOptionsWithDefaults,
    SourcemapsOptionsWithDefaults,
    Sourcemap,
} from '../types';

import { getExistingDebugIds } from './check-exists';
import { extractDebugId } from './debugId';
import type { Metadata, MultipartFileValue, Payload } from './payload';
import { getPayload } from './payload';
import {
    addSourcemapUploadMetrics,
    createSourcemapUploadMetrics,
    getSkippedExistingMetric,
    recordSourcemapUploadFailure,
    recordSourcemapUploadRetry,
} from './upload-metrics';

const green = chalk.green.bold;
const yellow = chalk.yellow.bold;
const red = chalk.red.bold;

type FileMetadata = {
    sourcemap: string;
    file: string;
};

type SourcemapWithDebugId = {
    sourcemap: Sourcemap;
    debugId?: string;
};

export const SOURCEMAPS_API_SUBDOMAIN = 'sourcemap-intake';
export const SOURCEMAPS_API_PATH = 'api/v2/srcmap';

export const getIntakeUrl = (site: string) => {
    const envIntake = getDDEnvValue('SOURCEMAP_INTAKE_URL');
    return envIntake || `https://${SOURCEMAPS_API_SUBDOMAIN}.${site}/${SOURCEMAPS_API_PATH}`;
};

// Use a function to get new streams for each retry.
export const getData =
    (payload: Payload, defaultHeaders: Record<string, string> = {}) =>
    async (): Promise<RequestData> => {
        return createRequestData({
            getForm: async () => {
                const form = new FormData();
                for (const [key, content] of payload.content) {
                    const value =
                        content.type === 'file'
                            ? // eslint-disable-next-line no-await-in-loop
                              await getFile(content.path, content.options)
                            : new Blob([content.value], { type: content.options.contentType });

                    form.append(key, value, content.options.filename);
                }
                return form;
            },
            defaultHeaders,
            zip: true,
        });
    };

export type UploadContext = {
    addMetric: (metric: Metric) => void;
    apiKey?: string;
    bundlerName: string;
    sendMetrics?: boolean;
    site: string;
    version: string;
    outDir: string;
};

export const upload = async (
    payloads: Payload[],
    options: SourcemapsOptionsWithDefaults,
    context: UploadContext,
    log: Logger,
) => {
    const errors: { metadata?: FileMetadata; error: Error }[] = [];
    const warnings: string[] = [];

    if (!context.apiKey) {
        errors.push({ error: new Error('No authentication token provided') });
        return { errors, warnings };
    }

    if (payloads.length === 0) {
        warnings.push('No sourcemaps to upload');
        return { errors, warnings };
    }

    const queueTimer = log.time('Queue uploads');
    // @ts-expect-error PQueue's default isn't typed.
    const Queue = PQueue.default ? PQueue.default : PQueue;
    const queue = new Queue({ concurrency: options.maxConcurrency });
    const intakeUrl = getIntakeUrl(context.site);
    const defaultHeaders = getOriginHeaders({
        bundler: context.bundlerName,
        plugin: 'sourcemaps',
        version: context.version,
    });
    const uploadMetrics = createSourcemapUploadMetrics(options);

    // Show a pretty summary of the configuration.
    const configurationString = prettyObject({
        ...options,
        intakeUrl,
        outDir: context.outDir,
        defaultHeaders: `\n${JSON.stringify(defaultHeaders, null, 2)}`,
    });

    const summary = `\nUploading ${green(payloads.length.toString())} sourcemaps with configuration:\n${configurationString}`;

    log.debug(summary);

    const addPromises = [];

    for (const payload of payloads) {
        const metadata = {
            sourcemap: (payload.content.get('source_map') as MultipartFileValue)?.path.replace(
                context.outDir,
                '.',
            ),
            file: (payload.content.get('minified_file') as MultipartFileValue)?.path.replace(
                context.outDir,
                '.',
            ),
        };

        addPromises.push(
            queue.add(async () => {
                try {
                    await doRequest({
                        auth: { apiKey: context.apiKey },
                        url: intakeUrl,
                        method: 'POST',
                        retryFetchErrors: true,
                        getData: getData(payload, defaultHeaders),
                        // On retry we store the error as a warning.
                        onRetry: (error: Error, attempt: number) => {
                            recordSourcemapUploadRetry(uploadMetrics, error, attempt);
                            const warningMessage = `Failed to upload ${yellow(metadata.sourcemap)} | ${yellow(metadata.file)}:\n  ${error.message}\nRetrying ${attempt}/${NB_RETRIES}`;
                            // This will be logged at the end of the process.
                            warnings.push(warningMessage);
                            log.debug(warningMessage);
                        },
                    });
                } catch (e: any) {
                    recordSourcemapUploadFailure(uploadMetrics, e);
                    errors.push({ metadata, error: e });
                    // Depending on the configuration we throw or not.
                    if (options.bailOnError === true) {
                        throw e;
                    }
                }
            }),
        );
    }
    queueTimer.end();
    log.debug(`Queued ${green(payloads.length.toString())} uploads.`);

    try {
        await Promise.all(addPromises);
        await queue.onIdle();
    } finally {
        addSourcemapUploadMetrics(uploadMetrics, context);
    }

    return { warnings, errors };
};

export type SourcemapsSenderContext = UploadContext & {
    git?: RepositoryData;
};

// Asks Datadog which of the debug IDs we are about to upload it already holds a sourcemap for.
// Fails open: on any error we log a warning and report no duplicates, so the upload proceeds with
// everything. Skipping a sourcemap that was actually needed is worse than a redundant upload.
const getDuplicateDebugIds = async (
    sourcemapsWithDebugIds: SourcemapWithDebugId[],
    options: DebugIdSourcemapsOptionsWithDefaults,
    context: SourcemapsSenderContext,
    log: Logger,
): Promise<Set<string>> => {
    const apiKey = context.apiKey;
    if (options.duplicateCheck !== true || !apiKey) {
        return new Set();
    }

    const debugIds = sourcemapsWithDebugIds
        .map(({ debugId }) => debugId)
        .filter((debugId): debugId is string => debugId !== undefined);

    const checkTimer = log.time('check existing sourcemaps');
    try {
        const duplicateDebugIds = await getExistingDebugIds(debugIds, {
            apiKey,
            bundlerName: context.bundlerName,
            site: context.site,
            version: context.version,
        });
        log.debug(
            `Found ${green(`${duplicateDebugIds.size}/${debugIds.length}`)} debug IDs that already exist in Datadog.`,
        );

        return duplicateDebugIds;
    } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        log.warn(`Could not check for existing sourcemaps, uploading all of them: ${errorMessage}`);

        return new Set();
    } finally {
        checkTimer.end();
    }
};

export const sendSourcemaps = async (
    sourcemaps: Sourcemap[],
    options: SourcemapsOptionsWithDefaults,
    context: SourcemapsSenderContext,
    log: Logger,
) => {
    const start = Date.now();
    const prefix = options.debugId === false ? options.minifiedPathPrefix : undefined;

    const metadata: Metadata = {
        git_repository_url: context.git?.remote,
        git_commit_sha: context.git?.hash,
        plugin_version: context.version,
        project_path: context.outDir,
        type: 'js_sourcemap',
        ...(options.debugId === false
            ? { service: options.service, version: options.releaseVersion }
            : {}),
    };

    const payloadsTimer = log.time('Compute payloads');
    // @ts-expect-error PQueue's default isn't typed.
    const Queue = PQueue.default ? PQueue.default : PQueue;
    const payloadsQueue = new Queue({ concurrency: options.maxConcurrency });
    const sourcemapsWithDebugIds: SourcemapWithDebugId[] = await payloadsQueue.addAll(
        sourcemaps.map((sourcemap) => async () => {
            const debugId = await extractDebugId(sourcemap.minifiedFilePath);
            return { sourcemap, debugId };
        }),
    );
    const debugIdCount = sourcemapsWithDebugIds.filter(({ debugId }) => debugId).length;
    log.debug(
        `Extracted debug_id for ${green(`${debugIdCount}/${sourcemaps.length}`)} sourcemaps.`,
    );

    if (options.debugId && sourcemaps.length > 0 && debugIdCount === 0) {
        payloadsTimer.end();
        const errorMsg = 'No debug ID found in any minified file. Aborting upload.';
        log.error(errorMsg);
        if (options.bailOnError === true) {
            throw new Error(errorMsg);
        }
        return;
    }

    const duplicateDebugIds = options.debugId
        ? await getDuplicateDebugIds(sourcemapsWithDebugIds, options, context, log)
        : new Set<string>();
    const skippedSourcemaps = options.debugId
        ? sourcemapsWithDebugIds.filter(({ debugId }) => !debugId)
        : [];
    const skippedDuplicates = options.debugId
        ? sourcemapsWithDebugIds.filter(
              ({ debugId }) => debugId !== undefined && duplicateDebugIds.has(debugId),
          )
        : [];
    const sourcemapsToUpload = options.debugId
        ? sourcemapsWithDebugIds.filter(
              ({ debugId }) => debugId !== undefined && !duplicateDebugIds.has(debugId),
          )
        : sourcemapsWithDebugIds;
    const payloads: Payload[] = await payloadsQueue.addAll(
        sourcemapsToUpload.map(
            ({ sourcemap, debugId }) =>
                async () =>
                    getPayload(sourcemap, metadata, prefix, context.git, debugId),
        ),
    );
    payloadsTimer.end();

    if (skippedDuplicates.length > 0) {
        for (const { sourcemap, debugId } of skippedDuplicates) {
            log.debug(
                `Skipping sourcemap ${sourcemap.sourcemapFilePath}: debug ID ${debugId} already exists in Datadog.`,
            );
        }
        log.info(
            `Skipped ${green(`${skippedDuplicates.length}/${sourcemaps.length}`)} sourcemaps that already exist in Datadog.`,
        );
        if (context.sendMetrics) {
            const skippedExistingMetric = getSkippedExistingMetric(skippedDuplicates.length);
            context.addMetric(skippedExistingMetric);
        }
    }

    const errors = payloads.map((payload) => payload.errors).flat();
    const warnings = [
        ...skippedSourcemaps.map(
            ({ sourcemap }) =>
                `Skipping sourcemap ${sourcemap.sourcemapFilePath} because no debug ID was found in ${sourcemap.minifiedFilePath}`,
        ),
        ...payloads.map((payload) => payload.warnings).flat(),
    ];

    if (warnings.length > 0) {
        log.warn(`Warnings while preparing payloads:\n    - ${warnings.join('\n    - ')}`);
    }

    if (errors.length > 0) {
        const errorMsg = `Failed to prepare payloads, aborting upload :\n    - ${errors.join('\n    - ')}`;
        log.error(errorMsg);
        // Depending on the configuration we throw or not.
        if (options.bailOnError === true) {
            throw new Error(errorMsg);
        }
        return;
    }

    // Every sourcemap that had a debug ID is already in Datadog, so there is no upload to run
    // and no upload summary to report. Logged above as part of the duplicate check.
    if (payloads.length === 0 && skippedDuplicates.length > 0) {
        return;
    }

    if (options.dryRun) {
        log.info(
            `[DRYRUN] Would have uploaded ${green(payloads.length.toString())} sourcemaps, skipping the upload.`,
        );
        return;
    }

    const uploadTimer = log.time('Upload sourcemaps');
    const { errors: uploadErrors, warnings: uploadWarnings } = await upload(
        payloads,
        options,
        {
            apiKey: context.apiKey,
            bundlerName: context.bundlerName,
            version: context.version,
            outDir: context.outDir,
            site: context.site,
            sendMetrics: context.sendMetrics,
            addMetric: context.addMetric,
        },
        log,
    );
    uploadTimer.end();
    log.debug(
        `Done uploading ${green(`${payloads.length - uploadErrors.length}/${payloads.length}`)} sourcemaps in ${green(formatDuration(Date.now() - start))}.`,
    );

    if (uploadErrors.length > 0) {
        const listOfErrors = `    - ${uploadErrors
            .map(({ metadata: fileMetadata, error }) => {
                const errorToPrint = error.cause || error.stack || error.message;
                if (fileMetadata) {
                    return `${red(fileMetadata.file)} | ${red(fileMetadata.sourcemap)} :\n${errorToPrint}`;
                }
                return errorToPrint;
            })
            .join('\n    - ')}`;

        const errorMsg = `Failed to upload some sourcemaps:\n${listOfErrors}`;
        log.error(errorMsg);

        // Depending on the configuration we throw or not.
        // This should not be reached as we'd have thrown earlier.
        if (options.bailOnError === true) {
            throw new Error(errorMsg);
        }
    }

    if (uploadWarnings.length > 0) {
        log.warn(`Warnings while uploading sourcemaps:\n    - ${uploadWarnings.join('\n    - ')}`);
    }
};

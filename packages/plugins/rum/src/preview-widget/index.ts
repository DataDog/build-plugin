// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, readFile } from '@dd/core/helpers/fs';
import { getAbsolutePath } from '@dd/core/helpers/paths';
import { doRequest } from '@dd/core/helpers/request';
import type { GlobalContext, InjectedValue, Logger, RequestOpts } from '@dd/core/types';
import path from 'path';

import type { PreviewBaselineQuery, PreviewWidgetOptionsWithDefaults } from '../types';

import { addFailingAudits } from './lighthouse';

export const PREVIEW_ENV = 'preview';
// Read by apps that initialize RUM themselves, to tag preview sessions.
export const PREVIEW_GLOBAL = '__DD_RUM_PREVIEW__';
export const WIDGET_FILE = 'rum-preview-widget.mjs';

export type BaselineResult = { data: unknown; warnings?: string[] } | { error: string };

type BaselineData = { views?: Record<string, Record<string, unknown>> } & Record<string, unknown>;

export const getBaselineQueryUrl = (query: PreviewBaselineQuery): string => {
    const url = new URL(query.url);
    url.searchParams.set('application_id', query.applicationId);
    url.searchParams.set('env', query.env ?? 'prod');
    url.searchParams.set('window', query.window ?? '7d');
    if (query.limit !== undefined) {
        url.searchParams.set('limit', String(query.limit));
    }
    for (const view of query.views ?? []) {
        url.searchParams.append('view', view);
    }
    return url.toString();
};

export const fetchBaseline = async (
    query: PreviewBaselineQuery,
    auth: { apiKey?: string; appKey?: string },
    fetchImpl?: RequestOpts['fetchImpl'],
): Promise<BaselineResult> => {
    if (!auth.apiKey || !auth.appKey) {
        return { error: 'Missing "auth.apiKey" or "auth.appKey" to query the baseline.' };
    }
    try {
        const data = await doRequest<unknown>({
            url: getBaselineQueryUrl(query),
            type: 'json',
            auth: { apiKey: auth.apiKey, appKey: auth.appKey },
            // GET without a body; only forwards the extra headers.
            getData: () => ({ headers: query.headers }),
            retries: 2,
            fetchImpl,
        });
        // The audit lists come from the Synthetics result of each view's latest Lighthouse run.
        const warnings = await addFailingAudits(
            data,
            new URL(query.url).origin,
            { apiKey: auth.apiKey, appKey: auth.appKey },
            fetchImpl,
        );
        return { data, warnings };
    } catch (error: any) {
        return { error: `Could not query the baseline at ${query.url}: ${error.message}` };
    }
};

// Query results win per view; the file can add fields the query doesn't return, like lighthouse.
export const mergeBaselines = (file: unknown, queried: unknown): unknown => {
    const base = (file ?? {}) as BaselineData;
    const top = queried as BaselineData;
    const views: Record<string, Record<string, unknown>> = { ...base.views };
    for (const [name, view] of Object.entries(top.views ?? {})) {
        views[name] = { ...views[name], ...view };
    }
    return { ...base, ...top, views };
};

export const loadBaseline = async (
    options: PreviewWidgetOptionsWithDefaults,
    context: Pick<GlobalContext, 'auth' | 'buildRoot'>,
    fetchImpl?: RequestOpts['fetchImpl'],
): Promise<{ result: BaselineResult; warnings: string[] }> => {
    const warnings: string[] = [];
    const file = options.baseline
        ? await readBaseline(options.baseline, context.buildRoot)
        : undefined;
    if (file && 'error' in file) {
        warnings.push(file.error);
    }
    if (!options.baselineQuery) {
        return { result: file ?? { error: 'No baseline configured for this build.' }, warnings };
    }
    const queried = await fetchBaseline(
        options.baselineQuery,
        options.baselineQuery.auth ?? context.auth,
        fetchImpl,
    );
    if ('error' in queried) {
        warnings.push(queried.error);
        return { result: queried, warnings };
    }
    warnings.push(...(queried.warnings ?? []));
    const fileData = file && 'data' in file ? file.data : undefined;
    return { result: { data: mergeBaselines(fileData, queried.data) }, warnings };
};

export const readBaseline = async (
    baselinePath: string,
    buildRoot: string,
): Promise<BaselineResult> => {
    const absolutePath = getAbsolutePath(buildRoot, baselinePath);
    try {
        return { data: JSON.parse(await readFile(absolutePath)) };
    } catch (error: any) {
        return { error: `Could not read the baseline at ${absolutePath}: ${error.message}` };
    }
};

// The module the host bundler emits as the lazy chunk: widget code plus the inlined baseline.
export const getWidgetModule = (
    widgetPath: string,
    options: PreviewWidgetOptionsWithDefaults,
    baseline: BaselineResult,
): string => {
    const loadBaselineCode =
        'data' in baseline
            ? `() => Promise.resolve(${JSON.stringify(baseline.data)})`
            : `() => Promise.reject(new Error(${JSON.stringify(baseline.error)}))`;
    return `import { startPreviewWidget } from ${JSON.stringify(widgetPath)};
startPreviewWidget({
    version: ${JSON.stringify(options.version)},
    site: ${JSON.stringify(options.site)},
    minSessions: ${JSON.stringify(options.minSessions)},
    loadBaseline: ${loadBaselineCode},
});
`;
};

// Runs in the entry: tags the session for the app's own RUM init, then lazy-loads the widget.
export const getLoaderCode = (modulePath: string, options: PreviewWidgetOptionsWithDefaults) =>
    `globalThis[${JSON.stringify(PREVIEW_GLOBAL)}] = ${JSON.stringify({ env: PREVIEW_ENV, version: options.version })};
import(${JSON.stringify(modulePath)}).catch((error) => {
    console.warn('[datadog-rum-preview-widget] Could not load the widget.', error);
});`;

export const getPreviewWidgetInjection = (
    options: PreviewWidgetOptionsWithDefaults,
    context: GlobalContext,
    log: Logger,
    widgetPath: string,
): InjectedValue => {
    return async () => {
        const { result: baseline, warnings } = await loadBaseline(options, context);
        for (const warning of warnings) {
            log.warn(`Preview widget: ${warning}`);
        }
        const modulePath = path.resolve(
            context.buildRoot,
            'node_modules',
            '.cache',
            'datadog-build-plugins',
            `${context.bundler.name}.${WIDGET_FILE}`,
        );
        await outputFile(modulePath, getWidgetModule(widgetPath, options, baseline));
        return getLoaderCode(modulePath, options);
    };
};

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, readFile } from '@dd/core/helpers/fs';
import { getAbsolutePath } from '@dd/core/helpers/paths';
import type { GlobalContext, InjectedValue, Logger } from '@dd/core/types';
import path from 'path';

import type { PreviewWidgetOptionsWithDefaults } from '../types';

export const PREVIEW_ENV = 'preview';
// Read by apps that initialize RUM themselves, to tag preview sessions.
export const PREVIEW_GLOBAL = '__DD_RUM_PREVIEW__';
export const WIDGET_FILE = 'rum-preview-widget.mjs';

export type BaselineResult = { data: unknown } | { error: string };

export const readBaseline = async (
    baselinePath: string | undefined,
    buildRoot: string,
): Promise<BaselineResult> => {
    if (!baselinePath) {
        return { error: 'No baseline configured for this build.' };
    }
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
    const loadBaseline =
        'data' in baseline
            ? `() => Promise.resolve(${JSON.stringify(baseline.data)})`
            : `() => Promise.reject(new Error(${JSON.stringify(baseline.error)}))`;
    return `import { startPreviewWidget } from ${JSON.stringify(widgetPath)};
startPreviewWidget({
    version: ${JSON.stringify(options.version)},
    site: ${JSON.stringify(options.site)},
    minSessions: ${JSON.stringify(options.minSessions)},
    loadBaseline: ${loadBaseline},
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
        const baseline = await readBaseline(options.baseline, context.buildRoot);
        if ('error' in baseline) {
            log.warn(`Preview widget: ${baseline.error}`);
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

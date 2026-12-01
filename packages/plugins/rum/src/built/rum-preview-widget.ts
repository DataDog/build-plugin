// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { AxeLike, PreviewWidgetRuntimeConfig } from '../preview-widget/runtime/types';
import { startPreviewWidget as start } from '../preview-widget/runtime/widget';

type Config = Omit<PreviewWidgetRuntimeConfig, 'loadAxe'> &
    Partial<Pick<PreviewWidgetRuntimeConfig, 'loadAxe'>>;

// axe-core is built next to this file, so the host bundler emits it as its own lazy chunk.
const loadAxe = (): Promise<AxeLike> =>
    // @ts-expect-error The .mjs file only exists in the built output.
    // eslint-disable-next-line import/no-unresolved
    import('./rum-preview-axe.mjs').then((module: { default: AxeLike }) => module.default);

export const startPreviewWidget = (config: Config): void => start({ loadAxe, ...config });

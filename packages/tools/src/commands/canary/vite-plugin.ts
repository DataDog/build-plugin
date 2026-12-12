// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { DEFAULT_FILE_EXTENSIONS } from '@dd/live-debugger-plugin/constants';
import { outdent } from 'outdent';

import type { PublishedPlugin } from './published-plugin';
import { LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV, packPublishedPlugin } from './published-plugin';
import type { TargetSetupContext } from './types';

export const VITE_PACKAGE = '@datadog/vite-plugin';
const VITE_PLUGIN: PublishedPlugin = {
    name: VITE_PACKAGE,
    directory: 'packages/published/vite-plugin',
};

export type CanaryViteConfigOptions = {
    // Extensions Live Debugger instruments besides its defaults, such as `.vue`.
    additionalFileExtensions?: readonly string[];
};

// Indentation of the Live Debugger options in the generated config.
const LIVE_DEBUGGER_OPTION_INDENT = ' '.repeat(20);

const getFileExtensionsOption = (additionalFileExtensions: readonly string[]): string => {
    if (additionalFileExtensions.length === 0) {
        return '';
    }

    const fileExtensions = [...DEFAULT_FILE_EXTENSIONS, ...additionalFileExtensions];
    const list = fileExtensions.map((extension) => `'${extension}'`).join(', ');
    return `\n${LIVE_DEBUGGER_OPTION_INDENT}fileExtensions: [${list}],`;
};

// Wraps a target's own Vite config and adds the Datadog plugin, so the target's
// config file stays untouched.
export const getCanaryViteConfig = (
    baseConfigSpecifier: string,
    { additionalFileExtensions = [] }: CanaryViteConfigOptions = {},
): string => {
    const fileExtensionsOption = getFileExtensionsOption(additionalFileExtensions);
    return outdent`
        import { datadogVitePlugin } from '${VITE_PACKAGE}';
        import { defineConfig, mergeConfig } from 'vite';

        import baseConfig from '${baseConfigSpecifier}';

        export default defineConfig(async (env) => {
            const config = typeof baseConfig === 'function' ? await baseConfig(env) : await baseConfig;
            return mergeConfig(config, {
                plugins: [
                    datadogVitePlugin({
                        logLevel: 'info',
                        liveDebugger: {
                            enable: process.env.${LIVE_DEBUGGER_ENV} === 'true',
                            namedOnly: process.env.${NAMED_ONLY_ENV} === 'true',${fileExtensionsOption}
                        },
                    }),
                ],
            });
        });
    `;
};

export const packVitePlugin = (
    context: TargetSetupContext,
    targetId: string,
): Promise<string[]> => {
    return packPublishedPlugin(context, targetId, VITE_PLUGIN);
};

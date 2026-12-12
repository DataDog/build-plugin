// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getCanaryViteConfig } from './vite-plugin';

describe('Vite plugin canary helpers', () => {
    test('should read the variables that switch Live Debugger settings between variants', () => {
        const config = getCanaryViteConfig('./vite.config.mts');

        expect(config).toContain("enable: process.env.BUILD_PLUGIN_LIVE_DEBUGGER === 'true'");
        expect(config).toContain(
            "namedOnly: process.env.BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY === 'true'",
        );
        expect(config).toContain("import baseConfig from './vite.config.mts';");
    });

    test('should keep the default file extensions unless a target adds some', () => {
        const defaultConfig = getCanaryViteConfig('./vite.config.mts');
        const vueConfig = getCanaryViteConfig('./vite.config.ts', {
            additionalFileExtensions: ['.vue'],
        });

        expect(defaultConfig).not.toContain('fileExtensions');
        expect(vueConfig).toContain(
            "\n                    fileExtensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue'],\n",
        );
        expect(vueConfig.replace(/\n\s*fileExtensions: .*/, '')).toBe(
            defaultConfig.replace('./vite.config.mts', './vite.config.ts'),
        );
    });
});

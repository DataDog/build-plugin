// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    getLiveDebuggerBuildEnvironment,
    getPeerDependencySpecifiers,
    hasDependency,
} from './published-plugin';

describe('Published plugin canary helpers', () => {
    test('should install the Live Debugger peer dependencies at their declared ranges', () => {
        const packageJson = {
            peerDependencies: {
                '@babel/parser': '^7.24.5',
                '@babel/traverse': '^7.24.5',
                '@babel/types': '^7.24.5',
                esbuild: '>=0.x',
            },
        };

        expect(getPeerDependencySpecifiers(packageJson, '@datadog/esbuild-plugin')).toEqual([
            '@babel/parser@^7.24.5',
            '@babel/traverse@^7.24.5',
            '@babel/types@^7.24.5',
        ]);
    });

    test('should fail when a Live Debugger peer dependency is not declared', () => {
        const packageJson = {
            peerDependencies: {
                '@babel/parser': '^7.24.5',
            },
        };

        expect(() => getPeerDependencySpecifiers(packageJson, '@datadog/vite-plugin')).toThrow(
            '@datadog/vite-plugin does not declare a peer dependency on @babel/traverse',
        );
    });

    const dependencyCases = [
        {
            description: 'find a runtime dependency',
            packageJson: { dependencies: { '@datadog/vite-plugin': '3.3.1' } },
            expected: true,
        },
        {
            description: 'find a development dependency',
            packageJson: { devDependencies: { '@datadog/vite-plugin': '3.3.1' } },
            expected: true,
        },
        {
            description: 'ignore a peer dependency',
            packageJson: { peerDependencies: { '@datadog/vite-plugin': '3.x' } },
            expected: false,
        },
    ];

    test.each(dependencyCases)('should $description', ({ packageJson, expected }) => {
        expect(hasDependency(packageJson, '@datadog/vite-plugin')).toBe(expected);
    });

    test('should switch only Live Debugger settings between variants', () => {
        const control = getLiveDebuggerBuildEnvironment('control');
        const allFunctions = getLiveDebuggerBuildEnvironment('all-functions');
        const namedOnly = getLiveDebuggerBuildEnvironment('named-only');

        expect(control).toEqual({
            ...allFunctions,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
        });
        expect(namedOnly).toEqual({
            ...allFunctions,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
        });
        expect(allFunctions).toMatchObject({
            BUILD_PLUGIN_LIVE_DEBUGGER: 'true',
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'false',
            BUILD_PLUGINS_ENV: 'development',
        });
    });
});

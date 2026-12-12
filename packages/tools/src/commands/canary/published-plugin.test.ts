// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    getBuildEnvironment,
    getPeerDependencySpecifiers,
    hasDependency,
    LIVE_DEBUGGER_ENV,
    NAMED_ONLY_ENV,
} from './published-plugin';

describe('Published plugin canary helpers', () => {
    test('should install the Live Debugger peer dependencies at their declared ranges', () => {
        const packageJson = {
            peerDependencies: {
                '@babel/parser': '^7.24.5',
                '@babel/traverse': '^7.24.5',
                '@babel/types': '^7.24.5',
                webpack: '>= 5.x < 6.x',
            },
        };

        const specifiers = getPeerDependencySpecifiers(packageJson, '@datadog/webpack-plugin');

        expect(specifiers).toEqual([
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
        const found = hasDependency(packageJson, '@datadog/vite-plugin');

        expect(found).toBe(expected);
    });

    const getChangedVariables = (
        from: Record<string, string | undefined>,
        to: Record<string, string | undefined>,
    ): string[] => {
        return Object.keys(to).filter((name) => to[name] !== from[name]);
    };

    test('should change one Live Debugger setting between each pair of variants', () => {
        const control = getBuildEnvironment('control');
        const allFunctions = getBuildEnvironment('all-functions');
        const namedOnly = getBuildEnvironment('named-only');

        const enabled = getChangedVariables(control, allFunctions);
        const namedOnlyEnabled = getChangedVariables(allFunctions, namedOnly);

        expect(enabled).toEqual([LIVE_DEBUGGER_ENV]);
        expect(namedOnlyEnabled).toEqual([NAMED_ONLY_ENV]);
    });
});

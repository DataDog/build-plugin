// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { allowLiveDebuggerWithEsbuild, containsLinkReference, createWebUiPhase } from './web-ui';

describe('web-ui canary target', () => {
    test('should detect nested Yarn link and portal references', () => {
        expect(
            containsLinkReference({
                resolutions: {
                    package: 'link:/tmp/package',
                },
            }),
        ).toBe(true);
        expect(
            containsLinkReference({
                resolutions: ['portal:/tmp/package'],
            }),
        ).toBe(true);
        expect(
            containsLinkReference({
                resolutions: {
                    package: 'npm:1.0.0',
                },
            }),
        ).toBe(false);
    });

    test('should vary only Live Debugger settings between builds', () => {
        const phase = createWebUiPhase('main');
        const control = phase.getBuildCommand('/web-ui', 'control');
        const allFunctions = phase.getBuildCommand('/web-ui', 'all-functions');
        const namedOnly = phase.getBuildCommand('/web-ui', 'named-only');

        expect(control.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
        });
        expect(allFunctions.env?.BUILD_PLUGIN_LIVE_DEBUGGER).toBe('true');
        expect(allFunctions.env?.BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY).toBe('false');
        expect(allFunctions.env).not.toHaveProperty('BUILD_PLUGIN_LIVE_DEBUGGER_INCLUDE');
        expect(allFunctions.env).not.toHaveProperty('BUILD_PLUGIN_LIVE_DEBUGGER_EXCLUDE');
    });

    test('should keep validation outside the timed build', () => {
        const phase = createWebUiPhase('main');
        const build = phase.getBuildCommand('/web-ui', 'control');
        const validation = phase.getValidationCommand?.('/web-ui', 'control');

        expect(build.args).toEqual(expect.arrayContaining(['--clean', '--no-validate']));
        expect(validation?.args).toEqual(expect.arrayContaining(['--no-build', '--validate']));
    });

    test('should use the dynamic split-deploys preset for the federated phase', () => {
        const phase = createWebUiPhase('federated');
        const build = phase.getBuildCommand('/web-ui', 'all-functions');

        expect(build.args).toEqual(
            expect.arrayContaining(['--split-deploys', '--entry-preset=split-deploys']),
        );
    });

    const bundlerCases = [
        {
            description: 'build the main entries with Rspack in the main phase',
            phaseId: 'main' as const,
            expected: {
                buildTool: 'rspack',
                bundler: '--bundler=rspack',
                entries:
                    '--entries=spa-rspack,react-core-rspack,dd-login-rspack,embed-rspack,polyfills-rspack,spa-internal-rspack,snapshot-print-rspack',
            },
        },
        {
            description: 'build the main entries with esbuild in the esbuild phase',
            phaseId: 'esbuild' as const,
            expected: {
                buildTool: 'esbuild',
                bundler: '--bundler=esbuild',
                entries:
                    '--entries=spa-esbuild,react-core-esbuild,dd-login-esbuild,embed-esbuild,polyfills-esbuild,spa-internal-esbuild,snapshot-print-esbuild',
            },
        },
    ];

    test.each(bundlerCases)('should $description', ({ phaseId, expected }) => {
        const phase = createWebUiPhase(phaseId);
        const build = phase.getBuildCommand('/web-ui', 'all-functions');

        expect(phase.buildTool).toBe(expected.buildTool);
        expect(build.args).toEqual(expect.arrayContaining([expected.bundler, expected.entries]));
    });

    test('should let web-ui turn Live Debugger on with any bundler', () => {
        const config = [
            'const liveDebugger =',
            "    bundler === 'rspack' && plugins.includes('liveDebugger')",
            '        ? getLiveDebuggerConfig()',
            '        : undefined;',
        ].join('\n');

        expect(allowLiveDebuggerWithEsbuild(config)).toBe(
            [
                'const liveDebugger =',
                "    plugins.includes('liveDebugger')",
                '        ? getLiveDebuggerConfig()',
                '        : undefined;',
            ].join('\n'),
        );
    });

    const unexpectedConfigCases = [
        {
            description: 'reject a config without the Rspack-only condition',
            config: "const liveDebugger = plugins.includes('liveDebugger');",
            expected: 'found 0',
        },
        {
            description: 'reject a config with several Rspack-only conditions',
            config: [
                "const a = bundler === 'rspack' && plugins.includes('liveDebugger');",
                "const b = bundler === 'rspack' && plugins.includes('liveDebugger');",
            ].join('\n'),
            expected: 'found 2',
        },
    ];

    test.each(unexpectedConfigCases)('should $description', ({ config, expected }) => {
        expect(() => allowLiveDebuggerWithEsbuild(config)).toThrow(expected);
    });
});

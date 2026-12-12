// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';

import { INSTRUMENTED_VARIANTS } from '../types';

import { containsLinkReference, createWebUiPhase } from './web-ui';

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

    test.each(INSTRUMENTED_VARIANTS)(
        'should have the %s build write its symbols outside the Rspack output directory',
        (variant) => {
            const phase = createWebUiPhase('federated');
            const symbolsPath = phase.getSymbolsPath('/web-ui', variant);

            // build-spa sets Rspack's output path to public/static, which Live Debugger
            // checks, and writes every entry and chunk below it.
            const isInOutput = isInsideDirectory(symbolsPath, '/web-ui/public/static');

            expect(isInOutput).toBe(false);
        },
    );

    test('should use the dynamic split-deploys preset for the federated phase', () => {
        const phase = createWebUiPhase('federated');
        const build = phase.getBuildCommand('/web-ui', 'all-functions');

        expect(build.args).toEqual(
            expect.arrayContaining(['--split-deploys', '--entry-preset=split-deploys']),
        );
    });
});

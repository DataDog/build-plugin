// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { CANARY_VARIANTS } from '../types';

import { createXtermPhase } from './xterm';

const OUTPUT_ROOT_ENV = 'CANARY_ESBUILD_OUTPUT_ROOT';

describe('xterm.js canary target', () => {
    test('should vary only Live Debugger settings and the output root between builds', () => {
        const phase = createXtermPhase();
        const control = phase.getBuildCommand('/xterm.js', 'control');
        const allFunctions = phase.getBuildCommand('/xterm.js', 'all-functions');
        const namedOnly = phase.getBuildCommand('/xterm.js', 'named-only');

        expect(control.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
            [OUTPUT_ROOT_ENV]: '/xterm.js/build/live-debugger-canary/package/control',
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
            [OUTPUT_ROOT_ENV]: '/xterm.js/build/live-debugger-canary/package/named-only',
        });
        expect(control.args).toEqual(allFunctions.args);
        expect(namedOnly.args).toEqual(allFunctions.args);
    });

    test.each(CANARY_VARIANTS)('should measure the directory the %s build writes to', (variant) => {
        const phase = createXtermPhase();
        const build = phase.getBuildCommand('/xterm.js', variant);
        const artifacts = phase.getArtifactSpec('/xterm.js', variant);

        expect(artifacts.roots).toEqual([build.env?.[OUTPUT_ROOT_ENV]]);
    });
});

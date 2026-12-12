// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputJson, rm } from '@dd/core/helpers/fs';
import os from 'os';
import path from 'path';

import { createChatwootPhase } from './chatwoot';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-chatwoot-${process.pid}`);
const CHATWOOT_ROOT = '/chatwoot';

describe('Chatwoot canary target', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should vary only Live Debugger settings and the output directory between builds', () => {
        const phase = createChatwootPhase();
        const control = phase.getBuildCommand(CHATWOOT_ROOT, 'control');
        const allFunctions = phase.getBuildCommand(CHATWOOT_ROOT, 'all-functions');
        const namedOnly = phase.getBuildCommand(CHATWOOT_ROOT, 'named-only');

        expect(control.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/control',
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/named-only',
        });
        expect(allFunctions.env).toMatchObject({
            BUILD_PLUGIN_LIVE_DEBUGGER: 'true',
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'false',
            RAILS_ENV: 'production',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/all-functions',
            // vite-plugin-ruby puts it in the URLs it emits, so it stays the same.
            VITE_RUBY_PUBLIC_OUTPUT_DIR: 'vite',
        });
        expect(control.args).toEqual(allFunctions.args);
        expect(namedOnly.args).toEqual(allFunctions.args);
    });

    test('should measure the directory vite-plugin-ruby builds each variant into', () => {
        const phase = createChatwootPhase();
        const build = phase.getBuildCommand(CHATWOOT_ROOT, 'named-only');
        const artifacts = phase.getArtifactSpec(CHATWOOT_ROOT, 'named-only');
        const publicDir = build.env?.VITE_RUBY_PUBLIC_DIR ?? '';
        const publicOutputDir = build.env?.VITE_RUBY_PUBLIC_OUTPUT_DIR ?? '';

        // vite-plugin-ruby ignores --outDir, and writes to <publicDir>/<publicOutputDir>.
        expect(build.args).not.toContain('--outDir');
        expect(publicDir).toContain('named-only');
        expect(artifacts.roots).toEqual([path.resolve(CHATWOOT_ROOT, publicDir, publicOutputDir)]);
    });

    test('should require a function from a .vue file in the symbols', async () => {
        await rm(TEST_ROOT);
        const phase = createChatwootPhase();
        const symbolsPath = phase.getSymbolsPath(TEST_ROOT, 'named-only');
        const symbols = {
            language: 'browser',
            scopes: [{ scope_type: 'MODULE', name: 'src/format.js', source_file: 'src/format.js' }],
        };
        await outputJson(symbolsPath, symbols);

        const assertion = phase.assertSymbols?.(symbolsPath);

        await expect(assertion).rejects.toThrow('contain no function from a .vue file');
    });
});

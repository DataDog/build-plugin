// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import { serializeSymbolTable } from '@dd/live-debugger-plugin/symbol-table/serialize';
import type { SymbolTableEntry } from '@dd/live-debugger-plugin/symbol-table/types';
import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';
import os from 'os';
import path from 'path';

import { INSTRUMENTED_VARIANTS } from '../types';

import { createChatwootPhase } from './chatwoot';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-chatwoot-${process.pid}`);
const SYMBOLS_PATH_ENV = 'DD_LIVE_DEBUGGER_SYMBOLS_PATH';
const CHATWOOT_ROOT = '/chatwoot';

// A function as Live Debugger instruments it, with the given function ID.
const getInstrumentedFunction = (functionId: string): string => {
    return [
        'function f() {',
        `  let $dd_p = globalThis.$dd_probes !== void 0 && $dd_probes('${functionId}');`,
        '  try { return 1; } catch ($dd_e) { if ($dd_p) $dd_throw($dd_p, $dd_e); throw $dd_e; }',
        '}',
    ].join('\n');
};

// Symbols as Live Debugger writes them, with a function in each source file.
const writeSymbols = async (symbolsPath: string, sourceFiles: string[]): Promise<void> => {
    const entries = sourceFiles.map((sourceFile, index): SymbolTableEntry => {
        return {
            key: `${sourceFile};${index}`,
            functionId: `functionId${index}`,
            name: 'setup',
            sourceFile,
            start: undefined,
            end: undefined,
            parentKey: undefined,
        };
    });
    const table = { entries, chunkDebugIds: undefined, fileChunkDebugIds: undefined };
    const symbols = serializeSymbolTable(table, undefined);
    await outputJson(symbolsPath, symbols);
};

describe('Chatwoot canary target', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should vary only Live Debugger settings and the output directory between builds', () => {
        const phase = createChatwootPhase(CHATWOOT_ROOT);
        const control = phase.getBuildCommand(CHATWOOT_ROOT, 'control');
        const allFunctions = phase.getBuildCommand(CHATWOOT_ROOT, 'all-functions');
        const namedOnly = phase.getBuildCommand(CHATWOOT_ROOT, 'named-only');

        expect(control.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/control',
            [SYMBOLS_PATH_ENV]: undefined,
        });
        expect(control.env).not.toHaveProperty(SYMBOLS_PATH_ENV);
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/named-only',
            [SYMBOLS_PATH_ENV]:
                '/chatwoot/public/vite-live-debugger-canary/app/named-only/live-debugger-symbols.json',
        });
        expect(allFunctions.env).toMatchObject({
            BUILD_PLUGIN_LIVE_DEBUGGER: 'true',
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'false',
            RAILS_ENV: 'production',
            VITE_RUBY_PUBLIC_DIR: 'public/vite-live-debugger-canary/app/all-functions',
            // vite-plugin-ruby puts it in the URLs it emits, so it stays the same.
            VITE_RUBY_PUBLIC_OUTPUT_DIR: 'vite',
            [SYMBOLS_PATH_ENV]:
                '/chatwoot/public/vite-live-debugger-canary/app/all-functions/live-debugger-symbols.json',
        });
        expect(control.args).toEqual(allFunctions.args);
        expect(namedOnly.args).toEqual(allFunctions.args);
    });

    test('should measure the directory vite-plugin-ruby builds each variant into', () => {
        const phase = createChatwootPhase(CHATWOOT_ROOT);
        const build = phase.getBuildCommand(CHATWOOT_ROOT, 'named-only');
        const artifacts = phase.getArtifactSpec(CHATWOOT_ROOT, 'named-only');
        const publicDir = build.env?.VITE_RUBY_PUBLIC_DIR ?? '';
        const publicOutputDir = build.env?.VITE_RUBY_PUBLIC_OUTPUT_DIR ?? '';

        // vite-plugin-ruby ignores --outDir, and writes to <publicDir>/<publicOutputDir>.
        expect(build.args).not.toContain('--outDir');
        expect(publicDir).toContain('named-only');
        expect(artifacts.roots).toEqual([path.resolve(CHATWOOT_ROOT, publicDir, publicOutputDir)]);
    });

    test.each(INSTRUMENTED_VARIANTS)(
        'should have the %s build write its symbols outside its output directory',
        (variant) => {
            const phase = createChatwootPhase(CHATWOOT_ROOT);
            const symbolsPath = phase.getBuildCommand(CHATWOOT_ROOT, variant).env?.[
                SYMBOLS_PATH_ENV
            ];
            const { roots } = phase.getArtifactSpec(CHATWOOT_ROOT, variant);

            // Live Debugger doesn't write its symbols inside the output directory.
            expect(symbolsPath).toBeDefined();
            for (const outputRoot of roots) {
                expect(isInsideDirectory(symbolsPath ?? '', outputRoot)).toBe(false);
            }
        },
    );

    test('should require symbols from .vue files where the build writes them', async () => {
        await rm(TEST_ROOT);
        const chunkPath = path.resolve(TEST_ROOT, 'chunk.js');
        await outputFile(chunkPath, getInstrumentedFunction('k3J9xQ2mZ8aB'));
        const phase = createChatwootPhase(TEST_ROOT);
        const symbolsPath = phase.getBuildCommand(TEST_ROOT, 'named-only').env?.[SYMBOLS_PATH_ENV];
        if (!symbolsPath) {
            throw new Error('The named-only build has no symbols path.');
        }

        await writeSymbols(symbolsPath, ['app/javascript/shared/helpers/format.js']);
        await expect(phase.assertArtifacts?.([chunkPath], 'named-only')).rejects.toThrow(
            'contain no function from a .vue file',
        );

        await writeSymbols(symbolsPath, [
            'app/javascript/shared/helpers/format.js',
            'app/javascript/dashboard/App.vue',
        ]);
        await expect(phase.assertArtifacts?.([chunkPath], 'named-only')).resolves.toBeUndefined();
    });
});

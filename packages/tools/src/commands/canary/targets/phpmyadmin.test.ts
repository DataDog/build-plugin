// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import { SYMBOL_TABLE_PATH_ENV } from '@dd/live-debugger-plugin/constants';
import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';
import os from 'os';
import path from 'path';

import { LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV } from '../published-plugin';
import type { CanaryPhase, InstrumentedVariant } from '../types';
import { INSTRUMENTED_VARIANTS } from '../types';

import { createPhpMyAdminPhase } from './phpmyadmin';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-phpmyadmin-${process.pid}`);
const PHPMYADMIN_ROOT = '/phpmyadmin';
const OUTPUT_ROOT = '/phpmyadmin/build/live-debugger-canary/app';
const MAIN_FILE = 'resources/js/main.ts';
const MAIN_SOURCE = `webpack://phpmyadmin/./${MAIN_FILE}`;
const MAIN_CONTENT = "import $ from 'jquery';\n\nconst onLoad = function (): void {};";

// A function as Live Debugger instruments it, with the given function ID.
const getInstrumentedFunction = (functionId: string): string => {
    return [
        'function f() {',
        `  let $dd_p = globalThis.$dd_probes !== void 0 && $dd_probes('${functionId}');`,
        '  try { return 1; } catch ($dd_e) { if ($dd_p) $dd_throw($dd_p, $dd_e); throw $dd_e; }',
        '}',
    ].join('\n');
};

// Where an instrumented build of the phase writes its Live Debugger symbols.
const getSymbolsPath = (phase: CanaryPhase, root: string, variant: InstrumentedVariant): string => {
    const symbolsPath = phase.getBuildCommand(root, variant).env?.[SYMBOL_TABLE_PATH_ENV];
    if (!symbolsPath) {
        throw new Error(`The ${variant} build has no symbols path.`);
    }
    return symbolsPath;
};

// Writes phpMyAdmin's main file, and an instrumented chunk of the named-only
// build whose source map shows `mappedContent` for it. Returns the chunk's path.
const writeNamedOnlyBuild = async (phase: CanaryPhase, mappedContent: string): Promise<string> => {
    await rm(TEST_ROOT);
    const mainPath = path.resolve(TEST_ROOT, MAIN_FILE);
    await outputFile(mainPath, MAIN_CONTENT);

    const [outputRoot] = phase.getArtifactSpec(TEST_ROOT, 'named-only').roots;
    if (!outputRoot) {
        throw new Error('The named-only build has no output directory.');
    }
    const chunkPath = path.resolve(outputRoot, 'main.js');
    const chunk = getInstrumentedFunction('k3J9xQ2mZ8aB');
    await outputFile(chunkPath, chunk);
    await outputJson(`${chunkPath}.map`, {
        version: 3,
        sources: [MAIN_SOURCE],
        sourcesContent: [mappedContent],
        mappings: '',
    });
    return chunkPath;
};

describe('phpMyAdmin canary target', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should vary only Live Debugger settings and output paths between builds', () => {
        const phase = createPhpMyAdminPhase(PHPMYADMIN_ROOT);
        const control = phase.getBuildCommand(PHPMYADMIN_ROOT, 'control');
        const allFunctions = phase.getBuildCommand(PHPMYADMIN_ROOT, 'all-functions');
        const namedOnly = phase.getBuildCommand(PHPMYADMIN_ROOT, 'named-only');
        const controlArgs = control.args.join(' ');
        const allFunctionsArgs = allFunctions.args.join(' ');
        const namedOnlyArgs = namedOnly.args.join(' ');
        const expectedControlArgs = namedOnlyArgs.replace('/named-only/', '/control/');
        const expectedAllFunctionsArgs = namedOnlyArgs.replace('/named-only/', '/all-functions/');

        expect(control.env).toEqual({
            ...allFunctions.env,
            [LIVE_DEBUGGER_ENV]: 'false',
            [SYMBOL_TABLE_PATH_ENV]: undefined,
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            [NAMED_ONLY_ENV]: 'true',
            [SYMBOL_TABLE_PATH_ENV]: `${OUTPUT_ROOT}/named-only/live-debugger-symbols.json`,
        });
        expect(allFunctions.env).toMatchObject({
            [LIVE_DEBUGGER_ENV]: 'true',
            [NAMED_ONLY_ENV]: 'false',
            [SYMBOL_TABLE_PATH_ENV]: `${OUTPUT_ROOT}/all-functions/live-debugger-symbols.json`,
        });
        expect(controlArgs).toBe(expectedControlArgs);
        expect(allFunctionsArgs).toBe(expectedAllFunctionsArgs);
    });

    test('should measure the directory each variant builds into', () => {
        const phase = createPhpMyAdminPhase(PHPMYADMIN_ROOT);
        const build = phase.getBuildCommand(PHPMYADMIN_ROOT, 'named-only');
        const artifacts = phase.getArtifactSpec(PHPMYADMIN_ROOT, 'named-only');
        const outputPathIndex = build.args.indexOf('--output-path');
        const outputPath = build.args[outputPathIndex + 1];

        expect(outputPathIndex).toBeGreaterThan(-1);
        // webpack-cli only takes an absolute output path.
        expect(outputPath).toBe(`${OUTPUT_ROOT}/named-only/js`);
        expect(artifacts.roots).toEqual([outputPath]);
    });

    test.each(INSTRUMENTED_VARIANTS)(
        'should have the %s build write its symbols outside its output directory',
        (variant) => {
            const phase = createPhpMyAdminPhase(PHPMYADMIN_ROOT);
            const symbolsPath = getSymbolsPath(phase, PHPMYADMIN_ROOT, variant);
            const { roots } = phase.getArtifactSpec(PHPMYADMIN_ROOT, variant);
            const rootsAroundSymbols = roots.filter((outputRoot) => {
                return isInsideDirectory(symbolsPath, outputRoot);
            });

            // Live Debugger doesn't write its symbols inside the output directory.
            expect(roots).not.toHaveLength(0);
            expect(rootsAroundSymbols).toEqual([]);
        },
    );

    test("should check the source maps against phpMyAdmin's files", async () => {
        const phase = createPhpMyAdminPhase(TEST_ROOT);
        const chunkPath = await writeNamedOnlyBuild(phase, 'var onLoad = function () {};');

        const assertion = phase.assertArtifacts?.([chunkPath], 'named-only');

        await expect(assertion).rejects.toThrow(`shows other content for ${MAIN_SOURCE}`);
    });

    test('should read the symbols where the build writes them', async () => {
        const phase = createPhpMyAdminPhase(TEST_ROOT);
        const symbolsPath = getSymbolsPath(phase, TEST_ROOT, 'named-only');
        // The checks that run before the symbols one need an instrumented chunk
        // whose source map shows phpMyAdmin's file as it is.
        const chunkPath = await writeNamedOnlyBuild(phase, MAIN_CONTENT);

        const assertion = phase.assertArtifacts?.([chunkPath], 'named-only');

        await expect(assertion).rejects.toThrow(symbolsPath);
    });
});

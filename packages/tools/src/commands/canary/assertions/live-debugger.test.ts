// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import type { SymbolTablePayload } from '@dd/live-debugger-plugin/symbol-table/serialize';
import { serializeSymbolTable } from '@dd/live-debugger-plugin/symbol-table/serialize';
import type { SymbolTableEntry } from '@dd/live-debugger-plugin/symbol-table/types';
import os from 'os';
import path from 'path';

import type { CanaryVariant, CommandResult } from '../types';

import {
    assertLiveDebuggerArtifacts,
    assertLiveDebuggerBuildOutput,
    assertSymbolsIncludeFileExtension,
} from './live-debugger';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-live-debugger-${process.pid}`);

// Symbols as Live Debugger writes them, with a function in each source file.
const getSymbols = (sourceFiles: string[]): SymbolTablePayload => {
    const entries = sourceFiles.map((sourceFile, index): SymbolTableEntry => {
        return {
            key: `${sourceFile};${index}`,
            functionId: `functionId${index}`,
            name: 'total',
            sourceFile,
            start: { line: 1, column: 0 },
            end: { line: 3, column: 0 },
            parentKey: undefined,
        };
    });
    const table = { entries, chunkDebugIds: undefined, fileChunkDebugIds: undefined };
    return serializeSymbolTable(table, undefined);
};

const resultWithOutput = (output: string): CommandResult => {
    return {
        durationMs: 1,
        exitCode: 0,
        output,
        signal: null,
    };
};

describe('Live Debugger canary assertions', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should require positive instrumentation only from the instrumented build', () => {
        expect(() => {
            assertLiveDebuggerBuildOutput(resultWithOutput('build complete'), 'control');
        }).not.toThrow();
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Live Debugger: 25/30 functions instrumented across 5/6 files'),
                'all-functions',
            );
        }).not.toThrow();
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Live Debugger: 0/30 functions instrumented across 0/6 files'),
                'all-functions',
            );
        }).toThrow('did not report any Live Debugger instrumentation');
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Live Debugger: 1/1 functions instrumented across 1/1 files'),
                'control',
            );
        }).toThrow('Control build unexpectedly ran Live Debugger');
    });

    test('should fail when instrumentation reports a recoverable transform error', () => {
        expect(() => {
            assertLiveDebuggerBuildOutput(
                resultWithOutput('Instrumentation Error in /consumer/app.ts: parse failed'),
                'all-functions',
            );
        }).toThrow('reported a Live Debugger error');
    });

    test('should require an emitted Live Debugger runtime marker', async () => {
        await rm(TEST_ROOT);
        const plainPath = path.resolve(TEST_ROOT, 'plain.js');
        const instrumentedPath = path.resolve(TEST_ROOT, 'instrumented.js');
        await outputFile(plainPath, 'function plain() {}');
        await outputFile(
            instrumentedPath,
            'globalThis.$dd_probes = globalThis.$dd_probes || (() => []);',
        );

        await expect(assertLiveDebuggerArtifacts([plainPath], 'named-only')).rejects.toThrow(
            'does not contain the Live Debugger runtime marker',
        );
        await expect(
            assertLiveDebuggerArtifacts([plainPath, instrumentedPath], 'named-only'),
        ).resolves.toBeUndefined();
    });

    const writeSymbolsFile = async (
        symbols: SymbolTablePayload | { scopes: unknown } | undefined,
    ): Promise<string> => {
        const symbolsPath = path.resolve(TEST_ROOT, 'symbols.json');
        await rm(TEST_ROOT);
        if (symbols) {
            await outputJson(symbolsPath, symbols);
        }
        return symbolsPath;
    };

    const acceptedSymbolsCases: {
        description: string;
        variant: CanaryVariant;
        symbols: SymbolTablePayload | undefined;
    }[] = [
        {
            description: 'accept symbols with a function from a .vue file',
            variant: 'named-only',
            symbols: getSymbols(['src/format.js', 'src/Cart.vue']),
        },
        {
            description: 'match the extension case-insensitively, as Live Debugger does',
            variant: 'all-functions',
            symbols: getSymbols(['src/Cart.VUE']),
        },
        {
            description: 'skip the control build, which writes no symbols',
            variant: 'control',
            symbols: undefined,
        },
    ];

    test.each(acceptedSymbolsCases)('should $description', async ({ variant, symbols }) => {
        const symbolsPath = await writeSymbolsFile(symbols);

        const assertion = assertSymbolsIncludeFileExtension(symbolsPath, variant, '.vue');

        await expect(assertion).resolves.toBeUndefined();
    });

    const rejectedSymbolsCases: {
        description: string;
        symbols: SymbolTablePayload | { scopes: unknown } | undefined;
        error: string;
    }[] = [
        {
            description: 'reject symbols without a function from a .vue file',
            symbols: getSymbols(['src/format.js', 'src/Cart.vue.js']),
            error: 'contain no function from a .vue file',
        },
        {
            description: 'reject a .vue file without functions',
            symbols: {
                scopes: [{ scope_type: 'MODULE', source_file: 'src/Cart.vue', scopes: [] }],
            },
            error: 'contain no function from a .vue file',
        },
        {
            description: 'reject an instrumented build that wrote no symbols',
            symbols: undefined,
            error: 'did not write Live Debugger symbols',
        },
        {
            description: 'reject symbols in an unknown format',
            symbols: { scopes: 'src/Cart.vue' },
            error: 'does not contain a list of scopes',
        },
    ];

    test.each(rejectedSymbolsCases)('should $description', async ({ symbols, error }) => {
        const symbolsPath = await writeSymbolsFile(symbols);

        const assertion = assertSymbolsIncludeFileExtension(symbolsPath, 'named-only', '.vue');

        await expect(assertion).rejects.toThrow(error);
    });
});

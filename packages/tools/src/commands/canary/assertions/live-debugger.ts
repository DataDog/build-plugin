// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { LIVE_DEBUGGER_PROBES_GLOBAL } from '@dd/core/constants';
import { existsSync, readFile } from '@dd/core/helpers/fs';

import type { JsonObject } from '../files';
import { isJsonObject, readJsonObject } from '../files';
import { CanaryCommandError } from '../runner';
import type { CanaryVariant, CommandResult } from '../types';

const ERROR_MARKERS = [
    'Instrumentation Error in ',
    'Failed to compose source map for ',
    'Invalid configuration for datadog-live-debugger-plugin',
];

export const assertLiveDebuggerBuildOutput = (
    result: CommandResult,
    variant: CanaryVariant,
): void => {
    for (const marker of ERROR_MARKERS) {
        if (result.output.includes(marker)) {
            throw new CanaryCommandError(
                `${variant} build reported a Live Debugger error containing "${marker}".`,
            );
        }
    }

    const summaryPattern =
        /Live Debugger: (\d+)\/(\d+) functions instrumented across (\d+)\/(\d+) files/g;
    const summaries = Array.from(result.output.matchAll(summaryPattern));
    if (variant === 'control') {
        if (summaries.length > 0) {
            throw new CanaryCommandError(
                'Control build unexpectedly ran Live Debugger instrumentation.',
            );
        }
        return;
    }

    const hasInstrumentation = summaries.some((summary) => {
        const instrumentedFunctions = Number(summary[1] ?? 0);
        const totalFunctions = Number(summary[2] ?? 0);
        const transformedFiles = Number(summary[3] ?? 0);
        return instrumentedFunctions > 0 && totalFunctions > 0 && transformedFiles > 0;
    });
    if (!hasInstrumentation) {
        throw new CanaryCommandError(
            'Instrumented build did not report any Live Debugger instrumentation.',
        );
    }
};

export const assertLiveDebuggerArtifacts = async (
    filePaths: string[],
    variant: CanaryVariant,
): Promise<void> => {
    if (variant === 'control') {
        return;
    }

    for (const filePath of filePaths) {
        const content = await readFile(filePath);
        if (
            content.includes(`${LIVE_DEBUGGER_PROBES_GLOBAL}?.`) ||
            content.includes(`${LIVE_DEBUGGER_PROBES_GLOBAL}.`)
        ) {
            return;
        }
    }

    throw new CanaryCommandError(
        'Instrumented build output does not contain the Live Debugger runtime marker.',
    );
};

// The files of a symbols dump, which has a top-level scope for each file with an
// instrumented function.
const getSymbolSourceFiles = (symbols: JsonObject, symbolsPath: string): string[] => {
    const { scopes } = symbols;
    if (!Array.isArray(scopes)) {
        throw new CanaryCommandError(`${symbolsPath} does not contain a list of scopes.`);
    }

    return scopes.flatMap((scope: unknown) => {
        const sourceFile = isJsonObject(scope) ? scope.source_file : undefined;
        return typeof sourceFile === 'string' ? [sourceFile] : [];
    });
};

// Live Debugger skips files whose extension it isn't configured for, without an
// error. A target that adds an extension, such as `.vue`, checks that the build
// instrumented at least one function from such a file. Function IDs don't say
// which file a function is in, so the check reads the symbols that the build
// wrote to `symbolsPath`, through DD_LIVE_DEBUGGER_SYMBOLS_PATH. Like Live
// Debugger, it matches extensions case-insensitively.
export const assertSymbolsIncludeFileExtension = async (
    symbolsPath: string,
    variant: CanaryVariant,
    extension: string,
): Promise<void> => {
    if (variant === 'control') {
        return;
    }

    if (!existsSync(symbolsPath)) {
        throw new CanaryCommandError(
            `Instrumented build did not write Live Debugger symbols to ${symbolsPath}.`,
        );
    }

    const symbols = await readJsonObject(symbolsPath);
    const sourceFiles = getSymbolSourceFiles(symbols, symbolsPath);
    const normalizedExtension = extension.toLowerCase();
    const hasFile = sourceFiles.some((sourceFile) => {
        return sourceFile.toLowerCase().endsWith(normalizedExtension);
    });
    if (!hasFile) {
        throw new CanaryCommandError(
            `Instrumented build's Live Debugger symbols contain no function from a ${extension} file.`,
        );
    }
};

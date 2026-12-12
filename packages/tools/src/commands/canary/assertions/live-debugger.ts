// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { LIVE_DEBUGGER_CATCH_FUNCTION } from '@dd/core/constants';
import { existsSync, readFile } from '@dd/core/helpers/fs';
import { LIVE_DEBUGGER_THROW_FUNCTION } from '@dd/live-debugger-plugin/constants';
import { stripVTControlCharacters } from 'util';

import { isJsonObject, readJsonObject } from '../files';
import { CanaryCommandError } from '../runner';
import type { CanaryVariant, CommandResult } from '../types';

// How a phase's instrumented builds use Live Debugger, which the canary checks.
export type LiveDebuggerExpectations = {
    // Whether instrumented functions report the exceptions that leave them to
    // Exception Replay, through `$dd_catch`, instead of to probes, through `$dd_throw`.
    exceptionReplay: boolean;
    // Whether the build emits source maps. Without them, the symbols have no line
    // numbers, and Live Debugger warns about it.
    sourceMaps: boolean;
};

const ERROR_MARKERS = [
    'Instrumentation Error in ',
    'Failed to compose source map for ',
    'Invalid configuration for datadog-live-debugger-plugin',
];

// A warning from Live Debugger, as a build prints it: `[warn|vite|live-debugger] ...`,
// or with the build's name, `[main build|warn|rspack|live-debugger] ...`.
const WARNING_PATTERN = /\[(?:[^[\]|]*\|)?warn\|[^[\]|]+\|live-debugger(?:>[^[\]]*)?\] (.+)/g;

// Every instrumented canary build logs these: the canary doesn't upload symbols,
// and doesn't add RUM's debug IDs to its builds.
const EXPECTED_WARNINGS = [
    /^Not uploading Live Debugger symbols: /,
    /^Live Debugger symbols: \d+ chunk\(s\) have no debug ID, /,
];
const NO_SOURCE_MAP_WARNING = /^Live Debugger symbols: \d+ chunk\(s\) have no source map, /;

// Logged, with the number of files that have instrumented functions, once a build
// wrote its symbols to DD_LIVE_DEBUGGER_SYMBOLS_PATH.
const SYMBOLS_WRITTEN_PATTERN = /Live Debugger symbols: wrote (\d+) file\(s\) to /g;

// The warnings in a build's output that its expectations don't account for, such
// as symbols that leave out functions.
const getUnexpectedWarnings = (
    output: string,
    { sourceMaps }: LiveDebuggerExpectations,
): string[] => {
    const expectedWarnings = sourceMaps
        ? EXPECTED_WARNINGS
        : [...EXPECTED_WARNINGS, NO_SOURCE_MAP_WARNING];
    const plainOutput = stripVTControlCharacters(output);
    const warnings = new Set<string>();
    for (const [, message = ''] of plainOutput.matchAll(WARNING_PATTERN)) {
        const warning = message.trim();
        const isExpected = expectedWarnings.some((pattern) => pattern.test(warning));
        if (!isExpected) {
            warnings.add(warning);
        }
    }
    return Array.from(warnings);
};

export const assertLiveDebuggerBuildOutput = (
    result: CommandResult,
    variant: CanaryVariant,
    expectations: LiveDebuggerExpectations,
): void => {
    for (const marker of ERROR_MARKERS) {
        if (result.output.includes(marker)) {
            throw new CanaryCommandError(
                `${variant} build reported a Live Debugger error containing "${marker}".`,
            );
        }
    }

    const unexpectedWarnings = getUnexpectedWarnings(result.output, expectations);
    if (unexpectedWarnings.length > 0) {
        const warnings = unexpectedWarnings.join(' ');
        throw new CanaryCommandError(
            `${variant} build logged Live Debugger warnings that the canary doesn't expect: ${warnings}`,
        );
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

    // The runner has every instrumented build write its symbols. The check reads
    // what the build reports rather than the file: every compilation of a
    // multi-compiler build, such as web-ui's, writes its own symbols to the same
    // path. A compilation that can't write them warns about it.
    const writtenSymbols = result.output.matchAll(SYMBOLS_WRITTEN_PATTERN);
    const writtenFileCounts = Array.from(writtenSymbols, (match) => {
        return Number(match[1] ?? 0);
    });
    const hasWrittenSymbols = writtenFileCounts.some((fileCount) => fileCount > 0);
    if (!hasWrittenSymbols) {
        throw new CanaryCommandError(
            'Instrumented build did not report writing Live Debugger symbols for any file.',
        );
    }
};

// A bare call of the global function `name`. Like Live Debugger's own scan of
// its markers, it skips member accesses, other identifiers that end with the
// name, and function declarations.
const getBareCallPattern = (name: string): RegExp => {
    const escapedName = name.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');
    return new RegExp(`(?<![\\w$.])(?<!\\bfunction\\s*\\*?\\s*)${escapedName}\\s*\\(`);
};

// The hook that the catch block of every instrumented function calls: Exception
// Replay's, or else the one that reports the exception to probes.
const getExceptionHooks = (exceptionReplay: boolean) => {
    const catchHook = {
        name: LIVE_DEBUGGER_CATCH_FUNCTION,
        call: getBareCallPattern(LIVE_DEBUGGER_CATCH_FUNCTION),
    };
    const throwHook = {
        name: LIVE_DEBUGGER_THROW_FUNCTION,
        call: getBareCallPattern(LIVE_DEBUGGER_THROW_FUNCTION),
    };
    return exceptionReplay
        ? { expected: catchHook, unexpected: throwHook }
        : { expected: throwHook, unexpected: catchHook };
};

// Checks that the build instrumented functions, and that they report exceptions
// the way the build's exceptionReplay option says.
export const assertLiveDebuggerArtifacts = async (
    filePaths: string[],
    variant: CanaryVariant,
    { exceptionReplay }: LiveDebuggerExpectations,
): Promise<void> => {
    if (variant === 'control') {
        return;
    }

    const hooks = getExceptionHooks(exceptionReplay);
    let hasRuntimeMarker = false;
    let hasExpectedHook = false;
    for (const filePath of filePaths) {
        const content = await readFile(filePath);
        if (hooks.unexpected.call.test(content)) {
            throw new CanaryCommandError(
                `${filePath} calls ${hooks.unexpected.name}, which builds with exceptionReplay: ${exceptionReplay} don't.`,
            );
        }
        hasRuntimeMarker ||= content.includes('$dd_probes');
        hasExpectedHook ||= hooks.expected.call.test(content);
    }

    if (!hasRuntimeMarker) {
        throw new CanaryCommandError(
            'Instrumented build output does not contain the Live Debugger runtime marker.',
        );
    }
    if (!hasExpectedHook) {
        throw new CanaryCommandError(
            `Instrumented build output never calls ${hooks.expected.name}, which every instrumented function calls with exceptionReplay: ${exceptionReplay}.`,
        );
    }
};

// The files in the symbols that a build wrote to `symbolsPath`. They have a
// top-level scope for each file with an instrumented function.
const readSymbolSourceFiles = async (symbolsPath: string): Promise<string[]> => {
    if (!existsSync(symbolsPath)) {
        throw new CanaryCommandError(
            `Instrumented build did not write Live Debugger symbols to ${symbolsPath}.`,
        );
    }

    const symbols = await readJsonObject(symbolsPath);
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
// which file a function is in, so the check reads the build's symbols. Like Live
// Debugger, it matches extensions case-insensitively.
export const assertSymbolsIncludeFileExtension = async (
    symbolsPath: string,
    extension: string,
): Promise<void> => {
    const sourceFiles = await readSymbolSourceFiles(symbolsPath);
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

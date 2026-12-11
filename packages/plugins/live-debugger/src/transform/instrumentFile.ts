// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { SourceMapInput } from '@jridgewell/remapping';
import type { SourceMap } from 'magic-string';
import type { SourceMapCompact } from 'unplugin';

import type { DecoratorSyntax, FunctionKind } from '../types';

import type { ReadableFunctionIds } from './functionId';
import { transformCode } from './index';

export interface LiveDebuggerWorkerInitData {
    honorSkipComments: boolean;
    functionTypes: FunctionKind[] | undefined;
    namedOnly: boolean;
    decorators: DecoratorSyntax;
    exceptionReplay: boolean;
}

export interface LiveDebuggerWorkerTask {
    code: string;
    filePath: string;
    repositoryRoot: string;
    hasUndefinedTopLevelThis: boolean;
    supportsOptionalChaining: boolean;
    inputMap?: SourceMapInput;
}

interface InstrumentFileCounts {
    failedCount: number;
    instrumentedCount: number;
    skippedByCommentCount: number;
    skippedFileCount: number;
    skippedUnsupportedCount: number;
    totalFunctions: number;
}

export type InstrumentFileResult =
    | (InstrumentFileCounts & {
          unchanged: true;
          instrumentedCount: 0;
      })
    | (InstrumentFileCounts & {
          unchanged: false;
          code: string;
          map?: SourceMapCompact | SourceMap;
          readableIds: ReadableFunctionIds;
          mapComposeError?: string;
      });

export type RemappingFn = typeof import('@jridgewell/remapping').default;

/**
 * Shared per-file Live Debugger transform + input source map composition.
 * Used identically on both the synchronous inline path and inside `worker.ts`.
 */
export function instrumentFile(
    task: LiveDebuggerWorkerTask,
    options: LiveDebuggerWorkerInitData,
    remappingFn: RemappingFn,
): InstrumentFileResult {
    const result = transformCode({
        code: task.code,
        filePath: task.filePath,
        repositoryRoot: task.repositoryRoot,
        honorSkipComments: options.honorSkipComments,
        functionTypes: options.functionTypes,
        namedOnly: options.namedOnly,
        decorators: options.decorators,
        exceptionReplay: options.exceptionReplay,
        hasUndefinedTopLevelThis: task.hasUndefinedTopLevelThis,
        supportsOptionalChaining: task.supportsOptionalChaining,
    });

    if (result.instrumentedCount === 0) {
        return {
            unchanged: true,
            failedCount: result.failedCount,
            instrumentedCount: 0,
            skippedByCommentCount: result.skippedByCommentCount,
            skippedFileCount: result.skippedFileCount,
            skippedUnsupportedCount: result.skippedUnsupportedCount,
            totalFunctions: result.totalFunctions,
        };
    }

    let composedMap: SourceMapCompact | SourceMap | undefined = result.map;
    let mapComposeError: string | undefined;
    if (result.map && task.inputMap) {
        try {
            composedMap = remappingFn(result.map as unknown as SourceMapInput, (_file, ctx) =>
                ctx.depth === 1 ? task.inputMap! : null,
            ) as unknown as SourceMapCompact;
        } catch (e) {
            mapComposeError = String(e);
            composedMap = result.map;
        }
    }

    return {
        unchanged: false,
        code: result.code,
        map: composedMap,
        readableIds: result.readableIds,
        mapComposeError,
        failedCount: result.failedCount,
        instrumentedCount: result.instrumentedCount,
        skippedByCommentCount: result.skippedByCommentCount,
        skippedFileCount: result.skippedFileCount,
        skippedUnsupportedCount: result.skippedUnsupportedCount,
        totalFunctions: result.totalFunctions,
    };
}

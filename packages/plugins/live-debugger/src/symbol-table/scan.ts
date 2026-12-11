// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { LIVE_DEBUGGER_CATCH_GLOBAL, LIVE_DEBUGGER_PROBES_GLOBAL } from '@dd/core/constants';

import { FUNCTION_ID_HASH_LENGTH, LIVE_DEBUGGER_THROW_METHOD } from '../constants';

// An instrumented function found in a chunk's code.
export type ScannedFunction = {
    functionId: string;
    // Offset of the `globalThis.$dd?.<id>` / `$dd.<id>` marker at the start of the function's body.
    probeOffset: number;
    // Offset of the `?.$ddt(` / `.$ddt(` or `$dc?.<id>(` / `$dc.<id>(` marker at the end of the body.
    endOffset: number | undefined;
    // Index of the enclosing instrumented function in the same list.
    parentIndex: number | undefined;
};

export type ChunkScan = {
    functions: ScannedFunction[];
    // False when the markers don't nest, so `endOffset` and `parentIndex` can't be trusted.
    paired: boolean;
};

const escapeRegExp = (value: string) => value.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');

const PROBES_GLOBAL_PATTERN = escapeRegExp(LIVE_DEBUGGER_PROBES_GLOBAL);
const CATCH_GLOBAL_PATTERN = escapeRegExp(LIVE_DEBUGGER_CATCH_GLOBAL);
const THROW_METHOD_PATTERN = escapeRegExp(LIVE_DEBUGGER_THROW_METHOD);
const FUNCTION_ID_PATTERN = `[A-Za-z$][A-Za-z0-9_$]{${FUNCTION_ID_HASH_LENGTH - 1}}`;

// Single-pass scanner for the three instrumentation markers:
//   1. Entry probe lookup: `(globalThis.)?$dd(.|?.)<id>` -> capture group 1 (`startId`)
//   2. Non-ER throw call:  `(.|?.)$ddt(`                  -> neither group set
//   3. ER catch call:      `(globalThis.)?$dc(.|?.)<id>(` -> capture group 2 (`catchId`)
const MARKER_RX = new RegExp(
    `(?<![\\w$.])(?:globalThis\\s*(?:\\?\\.|\\.)\\s*)?${PROBES_GLOBAL_PATTERN}\\s*(?:\\?\\.|\\.)\\s*(${FUNCTION_ID_PATTERN})(?![\\w$])` +
        `|(?:\\?\\.|\\.)\\s*${THROW_METHOD_PATTERN}\\s*\\(` +
        `|(?<![\\w$.])(?:globalThis\\s*(?:\\?\\.|\\.)\\s*)?${CATCH_GLOBAL_PATTERN}\\s*(?:\\?\\.|\\.)\\s*(${FUNCTION_ID_PATTERN})\\s*\\(`,
    'g',
);

// The runtime bootstrap injected into every chunk records the chunk's debug ID.
// Minifiers can drop the quotes around the key and change the quotes around the value.
const BUILD_METADATA_DEBUG_ID_RX =
    /__DD_LIVE_DEBUGGER_BUILD__\s*=\s*\{[^}]*?["']?debugId["']?\s*:\s*["']([0-9a-fA-F-]{36})["']/;

/**
 * Find the instrumented functions in a chunk's code, without parsing it.
 *
 * Every instrumented function contains one `$dd.<id>` (or `globalThis.$dd?.<id>`) lookup at the
 * start of its body and one call at its end, in the injected `catch`: `.$ddt(` (or `?.$ddt(`), or
 * `$dc.<id>(` (or `globalThis.$dc?.<id>(`) when built with Exception Replay. Minifiers keep both.
 * Pairing them like brackets gives each function's extent, and the nesting gives its enclosing
 * function.
 */
export const scanChunk = (code: string): ChunkScan => {
    const functions: ScannedFunction[] = [];
    const openFunctions: number[] = [];
    let paired = true;

    for (const match of code.matchAll(MARKER_RX)) {
        const offset = match.index;
        const startId = match[1];
        if (startId !== undefined) {
            functions.push({
                functionId: startId,
                probeOffset: offset,
                endOffset: undefined,
                parentIndex: openFunctions.at(-1),
            });
            openFunctions.push(functions.length - 1);
            continue;
        }

        const catchId = match[2];
        if (catchId !== undefined) {
            // Only the catch hook of the innermost open function closes it, which also skips
            // `$dc.<id>(` in strings. `.$ddt(` passes no function ID to check.
            const innermostFunction = openFunctions.at(-1);
            if (
                innermostFunction === undefined ||
                functions[innermostFunction].functionId !== catchId
            ) {
                continue;
            }
        }

        const closedFunction = openFunctions.pop();
        if (closedFunction === undefined) {
            paired = false;
            continue;
        }
        functions[closedFunction].endOffset = offset;
    }

    if (openFunctions.length > 0) {
        paired = false;
    }

    return { functions, paired };
};

// Read the chunk's debug ID from the runtime bootstrap.
export const readChunkDebugId = (code: string): string | undefined => {
    return BUILD_METADATA_DEBUG_ID_RX.exec(code)?.[1];
};

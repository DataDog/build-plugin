// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { LIVE_DEBUGGER_PROBES_GLOBAL } from '@dd/core/constants';
import { getChunkDebugId } from '@dd/core/helpers/debugId';
import type { ChunkInfo } from '@dd/core/types';

import type { LiveDebuggerOptionsWithDefaults } from './types';

const buildMetadataGlobal = '__DD_LIVE_DEBUGGER_BUILD__' as const;

type BuildMetadata = {
    service?: string;
    debugId?: string;
};

// Return the per-chunk runtime bootstrap. It defines `$dd` as an own `undefined`
// property on `globalThis` when absent so browsers can cache `globalThis.$dd` on
// a fast global property cell instead of walking the `Window` prototype chain on
// every call while dormant or before the SDK initializes. It also exposes build
// metadata to the Browser Debugger SDK:
//   - `service` (from `metadata.service`) defaults the SDK's service, so it
//     matches the service the symbol table is uploaded with.
//   - `debugId` is the chunk's debug ID, the same one its sourcemap is uploaded
//     with. Every sourcemap of a build is uploaded with the same git metadata,
//     so any chunk's debug ID identifies the build's repository and commit.
// The version is left out: it changes on every build, so it would change every
// chunk, and browsers would download unchanged chunks again after each deploy.
// The application passes it to the SDK's `init()` instead.
// The first chunk to execute defines the globals; later chunks keep them.
export const getRuntimeBootstrap = ({
    service,
    debugId,
}: Pick<LiveDebuggerOptionsWithDefaults, 'service' | 'debugId'>) => {
    return (chunk?: ChunkInfo): string => {
        // Without chunk info there is no debug ID to match, so don't invent one.
        const chunkDebugId = debugId && chunk ? getChunkDebugId(chunk) : undefined;
        // Undefined fields are left out by JSON.stringify.
        const buildMetadata: BuildMetadata = { service, debugId: chunkDebugId };
        const serializedBuildMetadata = JSON.stringify(buildMetadata);

        return (
            `if(typeof globalThis.${buildMetadataGlobal}==='undefined'){globalThis.${buildMetadataGlobal}=${serializedBuildMetadata}}` +
            `if(!('${LIVE_DEBUGGER_PROBES_GLOBAL}' in globalThis)){globalThis.${LIVE_DEBUGGER_PROBES_GLOBAL}=void 0}`
        );
    };
};

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { createHash } from 'crypto';

import { COMPONENT_ID_LENGTH } from './constants';

// `<module path>;<qualified name>`, the Live Debugger function ID format.
export const getSymbolKey = (modulePath: string, qualifiedName: string) =>
    `${modulePath};${qualifiedName}`;

// Stable ID of a component, hook or context: it changes only when the symbol is renamed or moved.
export const computeSymbolId = (namespace: string, symbolKey: string): string => {
    const digest = createHash('sha256').update(`${namespace};${symbolKey}`).digest('hex');
    // The low-order base36 digits of a 64-bit prefix are uniformly distributed.
    return BigInt(`0x${digest.slice(0, 16)}`)
        .toString(36)
        .padStart(COMPONENT_ID_LENGTH, '0')
        .slice(-COMPONENT_ID_LENGTH);
};

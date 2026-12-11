// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

// Minimum engine versions where esbuild preserves ES2020 optional chaining (`?.`) without
// downleveling it (Chrome/Edge 80-90, Opera 67-76, Node 14-16.0, and Deno 1.0-1.8 are downleveled
// by esbuild due to a V8 optional-chaining bug).
const OPTIONAL_CHAINING_MIN_VERSIONS: Readonly<Record<string, readonly [number, number]>> = {
    chrome: [91, 0],
    deno: [1, 9],
    edge: [91, 0],
    firefox: [74, 0],
    ios: [13, 4],
    node: [16, 1],
    opera: [77, 0],
    safari: [13, 1],
};

const ES_VERSION_RX = /^es(\d+)$/;
const ENGINE_VERSION_RX = /^([a-z]+)(\d+)(?:\.(\d+))?(?:\.\d+)?$/;

function isVersionAtLeast(
    actualMajor: number,
    actualMinor: number,
    minMajor: number,
    minMinor: number,
): boolean {
    if (actualMajor !== minMajor) {
        return actualMajor > minMajor;
    }
    return actualMinor >= minMinor;
}

function singleTargetSupportsOptionalChaining(rawTarget: string): boolean {
    const target = rawTarget.trim().toLowerCase();
    // Vite 3-6's `'modules'` preset includes `chrome87` and `edge88`, which esbuild downlevels.
    // Vite 7+'s `'baseline-widely-available'` preset targets Chrome/Edge 107+, Firefox 104+, Safari 16+.
    if (target === 'esnext' || target === 'baseline-widely-available') {
        return true;
    }

    const esMatch = ES_VERSION_RX.exec(target);
    if (esMatch) {
        const version = Number(esMatch[1]);
        return version >= 2020;
    }

    const engineMatch = ENGINE_VERSION_RX.exec(target);
    if (!engineMatch) {
        return false;
    }

    const minVersion = OPTIONAL_CHAINING_MIN_VERSIONS[engineMatch[1]];
    if (!minVersion) {
        return false;
    }

    const major = Number(engineMatch[2]);
    const minor = engineMatch[3] ? Number(engineMatch[3]) : 0;
    return isVersionAtLeast(major, minor, minVersion[0], minVersion[1]);
}

/**
 * Whether an esbuild/Vite `target` preserves ES2020 optional chaining (`?.`) without downleveling
 * it. Downleveling `?.` inflates the injected code and splits the symbol-table markers, so builds
 * targeting older environments emit the ES2015 `&&` form instead.
 */
export function targetSupportsOptionalChaining(
    target: string | readonly string[] | false | undefined,
): boolean {
    if (target === undefined || target === false) {
        return true;
    }

    const targets = typeof target === 'string' ? [target] : target;
    if (targets.length === 0) {
        return true;
    }

    return targets.every(singleTargetSupportsOptionalChaining);
}

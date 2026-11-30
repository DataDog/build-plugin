// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { REACT_BUILD_GLOBAL, REACT_RUNTIME_GLOBAL } from './constants';

/**
 * The snippet injected at the top of every chunk. It defines the runtime the transformed code
 * calls (`$dd_rc.s` stamps a component, hook or context with its ID) and registers the build in
 * `__DD_REACT__`, which `@datadog/browser-rum-react` reads. Idempotent: the first chunk to run
 * defines the runtime, later chunks only register their build.
 */
export const getReactRuntimeSnippet = (buildId: string): string => `
var g = globalThis;
if (!g.${REACT_RUNTIME_GLOBAL}) {
    g.${REACT_RUNTIME_GLOBAL} = {
        v: 1,
        s: function (target, id, flags) {
            if (target && (typeof target === 'function' || typeof target === 'object')) {
                try {
                    Object.defineProperty(target, '$dd', { value: { id: id, f: flags || 0 }, configurable: true });
                } catch (e) {}
            }
            return target;
        }
    };
}
var r = g.${REACT_BUILD_GLOBAL} || (g.${REACT_BUILD_GLOBAL} = { version: 1, buildId: undefined, builds: [] });
if (r.builds.indexOf(${JSON.stringify(buildId)}) === -1) { r.builds.push(${JSON.stringify(buildId)}); }
if (!r.buildId) { r.buildId = ${JSON.stringify(buildId)}; }
`;

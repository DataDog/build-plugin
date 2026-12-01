// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { REACT_BUILD_GLOBAL, REACT_RUNTIME_GLOBAL } from './constants';

/**
 * The snippet injected at the top of every chunk. It defines the runtime the transformed code
 * calls, and registers the build in `__DD_REACT__`, which `@datadog/browser-rum-react` reads.
 * Idempotent: the first chunk to run defines the runtime, later chunks only register their build.
 *
 * Runtime contract (`$dd_rc`):
 * - `s(target, id, flags)` stamps a component, hook or context with its ID and returns it;
 * - `r(id)` / `i(id, hookId)` push a context (a component render, a function created in a
 *   component or hook) and return a token; `o(token)` pops back to below it;
 * - `h()` returns the component rendering now, for hook bodies;
 * - `u(token, value)` pops before an `await` and returns the awaited value unchanged;
 * - `x(error, token)` tags an error object with the context at `token` (the innermost wins);
 * - `current()` / `tag(error)` are read by the SDK when a request or an error starts;
 * - `devtools.onCommit(listener)` subscribes to React commits through the DevTools global hook,
 *   which this snippet installs (or wraps, when React DevTools or react-refresh installed it
 *   first). It must run before react-dom evaluates: React reads the hook only then.
 */
export const getReactRuntimeSnippet = (buildId: string): string => `
var g = globalThis;
if (!g.${REACT_RUNTIME_GLOBAL}) {
    var contexts = [];
    var hooks = [];
    var tags = typeof WeakMap === 'function' ? new WeakMap() : undefined;
    var push = function (id, hookId) {
        contexts.push(id);
        hooks.push(hookId);
        return contexts.length;
    };
    var commitListeners = [];
    var renderers = [];
    var recordRenderer = function (renderer, id) {
        renderers.push({ id: id, version: renderer && (renderer.reconcilerVersion || renderer.version) });
    };
    var notifyCommit = function (rendererId, root) {
        for (var i = 0; i < commitListeners.length; i++) {
            try {
                commitListeners[i](root, rendererId);
            } catch (e) {}
        }
    };
    var hook = g.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (!hook) {
        var nextRendererId = 1;
        hook = {
            supportsFiber: true,
            renderers: new Map(),
            checkDCE: function () {},
            inject: function (renderer) {
                var id = nextRendererId++;
                hook.renderers.set(id, renderer);
                recordRenderer(renderer, id);
                return id;
            },
            onCommitFiberRoot: function (id, root) {
                notifyCommit(id, root);
            },
            onCommitFiberUnmount: function () {},
            onPostCommitFiberRoot: function () {}
        };
        try {
            Object.defineProperty(g, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true, writable: true });
        } catch (e) {}
    } else {
        // React looks the methods up on every call, so wrapping them works at any time.
        try {
            var originalInject = hook.inject;
            var originalCommit = hook.onCommitFiberRoot;
            hook.inject = function (renderer) {
                var id = originalInject.apply(this, arguments);
                recordRenderer(renderer, id);
                return id;
            };
            hook.onCommitFiberRoot = function (id, root) {
                try {
                    if (originalCommit) {
                        return originalCommit.apply(this, arguments);
                    }
                } finally {
                    notifyCommit(id, root);
                }
            };
            if (hook.renderers && hook.renderers.forEach) {
                hook.renderers.forEach(recordRenderer);
            }
        } catch (e) {}
    }
    var pop = function (token) {
        if (token > 0 && contexts.length >= token) {
            contexts.length = token - 1;
            hooks.length = token - 1;
        }
    };
    g.${REACT_RUNTIME_GLOBAL} = {
        v: 3,
        devtools: {
            renderers: renderers,
            onCommit: function (listener) {
                commitListeners.push(listener);
            }
        },
        s: function (target, id, flags) {
            if (target && (typeof target === 'function' || typeof target === 'object')) {
                try {
                    Object.defineProperty(target, '$dd', { value: { id: id, f: flags || 0 }, configurable: true });
                } catch (e) {}
            }
            return target;
        },
        r: push,
        i: push,
        h: function () {
            return contexts[contexts.length - 1];
        },
        o: pop,
        u: function (token, value) {
            pop(token);
            return value;
        },
        x: function (error, token) {
            var id = contexts[token - 1];
            if (tags && id && error && (typeof error === 'object' || typeof error === 'function') && !tags.has(error)) {
                tags.set(error, { c: id, hk: hooks[token - 1] });
            }
        },
        current: function () {
            var id = contexts[contexts.length - 1];
            return id ? { c: id, hk: hooks[hooks.length - 1] } : undefined;
        },
        tag: function (error) {
            return tags && error && (typeof error === 'object' || typeof error === 'function') ? tags.get(error) : undefined;
        }
    };
}
var r = g.${REACT_BUILD_GLOBAL} || (g.${REACT_BUILD_GLOBAL} = { version: 1, buildId: undefined, builds: [] });
if (r.builds.indexOf(${JSON.stringify(buildId)}) === -1) { r.builds.push(${JSON.stringify(buildId)}); }
if (!r.buildId) { r.buildId = ${JSON.stringify(buildId)}; }
`;

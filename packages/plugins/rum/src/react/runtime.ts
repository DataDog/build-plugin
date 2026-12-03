// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    PROLOGUE_KIND_LAYOUT_EFFECT,
    PROLOGUE_KIND_PASSIVE_EFFECT,
    REACT_BUILD_GLOBAL,
    REACT_RUNTIME_GLOBAL,
    REACT_RUNTIME_VERSION,
    STAMP_FLAG_PAGE,
} from './constants';

/**
 * The snippet injected at the top of the chunks that load with the page: the entries and the
 * chunks they import statically, so one of them runs before react-dom and before the runtime
 * module. It defines the runtime the transformed code calls, and registers the build in
 * `__DD_REACT__`, which `@datadog/browser-rum-react` reads. Idempotent: the first chunk to run
 * defines the runtime, later chunks only register their build.
 *
 * Runtime contract (`$dd_rc`):
 * - `s(target, id, flags)` stamps a component, hook or context with its ID and returns it, adding
 *   the page flag to the route leaf components registered with `addPages(ids)` by the snippet;
 * - `r(id)` / `i(id, hookId, kind)` push a context (a component render, a function created in a
 *   component or hook) and return a token; `o(token)` pops back to below it. `kind` marks effect
 *   callbacks and class `render` methods;
 * - `h()` returns the component rendering now, for hook bodies;
 * - `u(token, value)` pops before an `await` and returns the awaited value unchanged;
 * - `x(error, token)` tags an error object with the context at `token` (the innermost wins);
 * - `k()` returns the current context frame, and `j(frame)` pushes it back, for async functions
 *   that inherit their caller's context (`asyncContext`);
 * - `q(options, id, hookId)` copies TanStack Query options with `queryFn` / `mutationFn` wrapped
 *   to run in the context of the component that called the hook;
 * - `current()` / `tag(error)` are read by the SDK when a request or an error starts;
 * - `devtools.onCommit(listener)` subscribes to React commits through the DevTools global hook,
 *   which this snippet installs (or wraps, when React DevTools or react-refresh installed it
 *   first). It must run before react-dom evaluates: React reads the hook only then;
 * - `signals.enable()` starts timing component bodies and effect callbacks (v5), and
 *   `signals.take()` returns what was recorded since its last call and resets it:
 *   `{ bodies: {id: [count, ms]}, effects: {id: [passiveRuns, passiveMs, layoutRuns, layoutMs]},
 *   window?: [start, end] }`. Times are self times: nested timed frames are excluded.
 */
export const getReactRuntimeSnippet = (buildId: string, pageIds: string[] = []): string => `
var g = globalThis;
if (!g.${REACT_RUNTIME_GLOBAL}) {
    var contexts = [];
    var hooks = [];
    // 1 for frames pushed by an async function inheriting its caller's context.
    var inherited = [];
    var tags = typeof WeakMap === 'function' ? new WeakMap() : undefined;
    var push = function (id, hookId, isInherited) {
        contexts.push(id);
        hooks.push(hookId);
        inherited.push(isInherited ? 1 : 0);
        return contexts.length;
    };
    // Route leaf components of every build on the page, flagged as pages when stamped.
    var pages = {};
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
    // Prologue signals. Until \`signals.enable()\`, a prologue costs one check of \`recording\` and
    // a pop one check of \`timedCount\`.
    var perf = g.performance;
    var recording = false;
    var timedCount = 0;
    // The timed frames still open, innermost last: token, component ID, kind, start, nested ms.
    var timedTokens = [];
    var timedIds = [];
    var timedKinds = [];
    var timedStarts = [];
    var timedNested = [];
    var bodies = {};
    var effects = {};
    var windowStart;
    var windowEnd;
    var begin = function (token, id, kind) {
        timedTokens[timedCount] = token;
        timedIds[timedCount] = id;
        timedKinds[timedCount] = kind;
        timedNested[timedCount] = 0;
        timedStarts[timedCount] = perf.now();
        timedCount++;
    };
    // Closes the timed frames the pop to \`token\` removes.
    var end = function (token) {
        var at;
        while (timedCount && timedTokens[timedCount - 1] >= token) {
            at = at === undefined ? perf.now() : at;
            timedCount--;
            var start = timedStarts[timedCount];
            var elapsed = at - start;
            var own = Math.max(0, elapsed - timedNested[timedCount]);
            var id = timedIds[timedCount];
            var kind = timedKinds[timedCount];
            if (timedCount) {
                timedNested[timedCount - 1] += elapsed;
            }
            if (kind === ${PROLOGUE_KIND_PASSIVE_EFFECT} || kind === ${PROLOGUE_KIND_LAYOUT_EFFECT}) {
                var effect = effects[id] || (effects[id] = [0, 0, 0, 0]);
                var slot = kind === ${PROLOGUE_KIND_PASSIVE_EFFECT} ? 0 : 2;
                effect[slot]++;
                effect[slot + 1] += own;
            } else {
                var body = bodies[id] || (bodies[id] = [0, 0]);
                body[0]++;
                body[1] += own;
                if (windowStart === undefined || start < windowStart) {
                    windowStart = start;
                }
                windowEnd = at;
            }
        }
    };
    var pop = function (token) {
        if (token > 0 && contexts.length >= token) {
            if (timedCount) {
                end(token);
            }
            contexts.length = token - 1;
            hooks.length = token - 1;
            inherited.length = token - 1;
        }
    };
    g.${REACT_RUNTIME_GLOBAL} = {
        v: ${REACT_RUNTIME_VERSION},
        devtools: {
            renderers: renderers,
            onCommit: function (listener) {
                commitListeners.push(listener);
            }
        },
        signals: {
            enable: function () {
                recording = !!perf && typeof perf.now === 'function';
                return recording;
            },
            take: function () {
                var taken = { bodies: bodies, effects: effects };
                if (windowStart !== undefined) {
                    taken.window = [windowStart, windowEnd];
                }
                bodies = {};
                effects = {};
                windowStart = windowEnd = undefined;
                return taken;
            }
        },
        s: function (target, id, flags) {
            if (target && (typeof target === 'function' || typeof target === 'object')) {
                var f = (flags || 0) | (pages[id] === 1 ? ${STAMP_FLAG_PAGE} : 0);
                try {
                    Object.defineProperty(target, '$dd', { value: { id: id, f: f }, configurable: true });
                } catch (e) {}
            }
            return target;
        },
        addPages: function (ids) {
            for (var i = 0; i < ids.length; i++) {
                pages[ids[i]] = 1;
            }
        },
        r: function (id) {
            var token = push(id);
            if (recording) {
                begin(token, id, 0);
            }
            return token;
        },
        // \`hookId\` is 0 in effect prologues of components, which pass a \`kind\` after it.
        i: function (id, hookId, kind) {
            var token = push(id, hookId || undefined);
            if (recording && kind) {
                begin(token, id, kind);
            }
            return token;
        },
        k: function () {
            var index = contexts.length - 1;
            return contexts[index] ? { c: contexts[index], hk: hooks[index] } : undefined;
        },
        j: function (frame) {
            return push(frame && frame.c, frame && frame.hk, 1);
        },
        q: function (options, id, hookId) {
            if (!options || typeof options !== 'object') {
                return options;
            }
            var copy = Object.assign({}, options);
            ['queryFn', 'mutationFn'].forEach(function (key) {
                var fn = options[key];
                if (typeof fn === 'function') {
                    copy[key] = function () {
                        var token = push(id, hookId);
                        try {
                            return fn.apply(this, arguments);
                        } finally {
                            pop(token);
                        }
                    };
                }
            });
            return copy;
        },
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
                tags.set(error, { c: id, hk: hooks[token - 1], a: inherited[token - 1] || undefined });
            }
        },
        current: function () {
            var index = contexts.length - 1;
            return contexts[index]
                ? { c: contexts[index], hk: hooks[index], a: inherited[index] || undefined }
                : undefined;
        },
        tag: function (error) {
            return tags && error && (typeof error === 'object' || typeof error === 'function') ? tags.get(error) : undefined;
        }
    };
}
${
    pageIds.length
        ? `if (g.${REACT_RUNTIME_GLOBAL}.addPages) { g.${REACT_RUNTIME_GLOBAL}.addPages(${JSON.stringify(pageIds)}); }
`
        : ''
}var r = g.${REACT_BUILD_GLOBAL} || (g.${REACT_BUILD_GLOBAL} = { version: 1, buildId: undefined, builds: [] });
if (r.builds.indexOf(${JSON.stringify(buildId)}) === -1) { r.builds.push(${JSON.stringify(buildId)}); }
if (!r.buildId) { r.buildId = ${JSON.stringify(buildId)}; }
`;

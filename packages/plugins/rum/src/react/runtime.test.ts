// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import vm from 'vm';

import { REACT_RUNTIME_VERSION } from './constants';
import { getReactRuntimeSnippet } from './runtime';

type Signals = {
    bodies: Record<string, [number, number]>;
    effects: Record<string, [number, number, number, number]>;
    window?: [number, number];
};
type Runtime = {
    v: number;
    r: (id: string) => number;
    i: (id: string, hookId?: string | 0, kind?: number) => number;
    o: (token: number) => void;
    u: (token: number, value: unknown) => unknown;
    current: () => { c: string; hk?: string } | undefined;
    signals: { enable: () => boolean; take: () => Signals };
};

// The snippet in a sandbox whose `performance.now()` returns `clock.now` and counts its calls.
const install = ({ withPerformance = true } = {}) => {
    const clock = { now: 0, calls: 0 };
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    if (withPerformance) {
        sandbox.performance = {
            now: () => {
                clock.calls += 1;
                return clock.now;
            },
        };
    }
    vm.createContext(sandbox);
    vm.runInContext(`(() => {${getReactRuntimeSnippet('build')}})()`, sandbox);
    return { runtime: sandbox.$dd_rc as Runtime, clock };
};

describe('React runtime: prologue signals', () => {
    test('is version 5', () => {
        expect(REACT_RUNTIME_VERSION).toBe(5);
        expect(install().runtime.v).toBe(5);
    });

    test('records nothing and reads no clock until enabled', () => {
        const { runtime, clock } = install();
        const token = runtime.r('page0001');
        runtime.o(runtime.i('page0001', 0, 1));
        runtime.o(token);
        expect(clock.calls).toBe(0);
        expect(runtime.signals.take()).toEqual({ bodies: {}, effects: {} });
    });

    test('times component bodies, without the bodies nested in them', () => {
        const { runtime, clock } = install();
        expect(runtime.signals.enable()).toBe(true);
        clock.now = 10;
        const parent = runtime.r('parent01');
        clock.now = 11;
        // A component called as a function in its parent's body.
        const child = runtime.r('child001');
        clock.now = 14;
        runtime.o(child);
        clock.now = 15;
        runtime.o(parent);
        clock.now = 20;
        runtime.o(runtime.r('child001'));

        expect(runtime.signals.take()).toEqual({
            bodies: { parent01: [1, 2], child001: [2, 3] },
            effects: {},
            window: [10, 20],
        });
    });

    test('times effect callbacks for the component of their context, by kind', () => {
        const { runtime, clock } = install();
        runtime.signals.enable();
        const passive = runtime.i('page0001', 0, 1);
        clock.now = 2;
        runtime.o(passive);
        // An effect created in a custom hook: the context is the calling component's.
        const layout = runtime.i('page0001', 'usehook1', 2);
        clock.now = 5;
        runtime.o(layout);
        // A plain inner function isn't timed.
        runtime.o(runtime.i('page0001'));

        expect(runtime.signals.take()).toEqual({
            bodies: {},
            effects: { page0001: [1, 2, 1, 3] },
        });
    });

    test('take returns what was recorded since its last call', () => {
        const { runtime, clock } = install();
        runtime.signals.enable();
        runtime.o(runtime.r('page0001'));
        expect(runtime.signals.take().bodies).toEqual({ page0001: [1, 0] });
        expect(runtime.signals.take()).toEqual({ bodies: {}, effects: {} });

        const open = runtime.r('page0001');
        expect(runtime.signals.take()).toEqual({ bodies: {}, effects: {} });
        clock.now = 4;
        runtime.o(open);
        expect(runtime.signals.take()).toEqual({
            bodies: { page0001: [1, 4] },
            effects: {},
            window: [0, 4],
        });
    });

    test('an async effect is timed until its first await', () => {
        const { runtime, clock } = install();
        runtime.signals.enable();
        const token = runtime.i('page0001', 0, 1);
        clock.now = 3;
        runtime.u(token, Promise.resolve());
        clock.now = 9;
        // The resume push carries no kind.
        runtime.o(runtime.i('page0001'));
        expect(runtime.signals.take().effects).toEqual({ page0001: [1, 3, 0, 0] });
    });

    test('a pop closes the timed frames above it that were not popped', () => {
        const { runtime, clock } = install();
        runtime.signals.enable();
        const parent = runtime.r('parent01');
        runtime.r('child001');
        clock.now = 2;
        runtime.o(parent);
        expect(runtime.signals.take().bodies).toEqual({ parent01: [1, 0], child001: [1, 2] });
    });

    test('frames pushed before enable() are not timed', () => {
        const { runtime } = install();
        const token = runtime.r('page0001');
        runtime.signals.enable();
        runtime.o(token);
        expect(runtime.signals.take()).toEqual({ bodies: {}, effects: {} });
    });

    test('effect prologues of components leave the hook unset', () => {
        const { runtime } = install();
        const token = runtime.i('page0001', 0, 1);
        expect(runtime.current()).toEqual({ c: 'page0001', hk: undefined, a: undefined });
        runtime.o(token);
    });

    test('cannot be enabled without performance.now()', () => {
        const { runtime } = install({ withPerformance: false });
        expect(runtime.signals.enable()).toBe(false);
        runtime.o(runtime.r('page0001'));
        expect(runtime.signals.take()).toEqual({ bodies: {}, effects: {} });
    });
});

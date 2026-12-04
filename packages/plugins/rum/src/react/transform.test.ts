// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { parse } from '@babel/parser';
import vm from 'vm';

import { RUNTIME_MODULE_ID } from './constants';
import { getReactRuntimeSnippet } from './runtime';
import { getRuntimeModuleCode, transformModule } from './transform';

type Context = { c: string; hk?: string; a?: number } | undefined;
type Runtime = { current: () => Context; tag: (error: unknown) => Context };

// Transforms `code` and runs it with the injected runtime, returning the sandbox's globals.
const run = (
    code: string,
    options: { asyncContext?: boolean; globals?: Record<string, unknown> } = {},
) => {
    const result = transformModule({
        code,
        modulePath: 'src/App.jsx',
        absolutePath: '/repo/src/App.jsx',
        namespace: 'test',
        asyncContext: options.asyncContext,
    });
    if (!result) {
        throw new Error('nothing transformed');
    }
    // The output must stay valid JavaScript.
    parse(result.code, { sourceType: 'unambiguous', plugins: ['jsx'] });

    const sandbox: Record<string, unknown> = { ...options.globals };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`(() => {${getReactRuntimeSnippet('build')}})()`, sandbox);
    vm.runInContext(result.code, sandbox);
    const runtime = sandbox.$dd_rc as Runtime;
    const idOf = (name: string) =>
        [...result.entries.components, ...result.entries.hooks].find(
            (entry) => entry.name === name,
        )!.id;
    return { sandbox, runtime, idOf, code: result.code };
};

const PRELUDE = `
var effects = [];
function jsx(type, props) { return { type: type, props: props }; }
function useEffect(callback) { effects.push(callback); }
`;

describe('React transform: attribution prologues', () => {
    test('functions created in a component run in its context, after it rendered', () => {
        const { sandbox, runtime, idOf } = run(`${PRELUDE}
            var seen = [];
            function SettingsPage() {
                useEffect(() => { seen.push(globalThis.$dd_rc.current()); });
                return jsx('div', {});
            }
            SettingsPage();
        `);
        expect(runtime.current()).toBeUndefined();
        (sandbox.effects as Array<() => void>)[0]();
        expect(sandbox.seen).toEqual([{ c: idOf('SettingsPage'), hk: undefined, a: undefined }]);
        expect(runtime.current()).toBeUndefined();
    });

    test('functions created in a custom hook run in the calling component context', () => {
        const { sandbox, idOf } = run(`${PRELUDE}
            var seen = [];
            function useProfile() {
                useEffect(() => { seen.push(globalThis.$dd_rc.current()); });
            }
            function ProfileForm() {
                useProfile();
                return jsx('form', {});
            }
            ProfileForm();
        `);
        (sandbox.effects as Array<() => void>)[0]();
        expect(sandbox.seen).toEqual([
            { c: idOf('ProfileForm'), hk: idOf('useProfile'), a: undefined },
        ]);
    });

    test('async functions created in a component get their context back after each await', async () => {
        const { sandbox, runtime, idOf } = run(`${PRELUDE}
            var seen = [];
            function Uploader() {
                var upload = async () => {
                    await Promise.resolve();
                    seen.push(globalThis.$dd_rc.current());
                    return await Promise.resolve(42);
                };
                globalThis.upload = upload;
                return jsx('button', {});
            }
            Uploader();
        `);
        const pending = (sandbox.upload as () => Promise<number>)();
        // Suspended at the first await: nothing left on the stack.
        expect(runtime.current()).toBeUndefined();
        await expect(pending).resolves.toBe(42);
        expect(sandbox.seen).toEqual([{ c: idOf('Uploader'), hk: undefined, a: undefined }]);
        expect(runtime.current()).toBeUndefined();
    });

    test('errors thrown in a component or its callbacks are tagged with the innermost context', () => {
        const { sandbox, runtime, idOf } = run(`${PRELUDE}
            // Throws only: recognised as a component because the module renders it.
            function Thrower() {
                throw new Error('render');
            }
            function App() {
                return jsx(Thrower, {});
            }
            function Button() {
                globalThis.onClick = () => { throw new Error('click'); };
                return jsx('button', {});
            }
            Button();
        `);
        let renderError: unknown;
        try {
            (sandbox.Thrower as () => void)();
        } catch (error) {
            renderError = error;
        }
        let clickError: unknown;
        try {
            (sandbox.onClick as () => void)();
        } catch (error) {
            clickError = error;
        }
        expect(runtime.tag(renderError)?.c).toBe(idOf('Thrower'));
        expect(runtime.tag(clickError)?.c).toBe(idOf('Button'));
        expect(runtime.current()).toBeUndefined();
    });

    test('module-level async functions inherit the caller context across awaits (asyncContext)', async () => {
        const { sandbox, runtime, idOf } = run(
            `${PRELUDE}
            var seen = [];
            var store = {
                upload: async () => {
                    await Promise.resolve();
                    seen.push(globalThis.$dd_rc.current());
                },
            };
            function UploadButton() {
                globalThis.onClick = () => store.upload();
                return jsx('button', {});
            }
            UploadButton();
        `,
            { asyncContext: true },
        );
        await (sandbox.onClick as () => Promise<void>)();
        expect(sandbox.seen).toEqual([{ c: idOf('UploadButton'), hk: undefined, a: 1 }]);
        expect(runtime.current()).toBeUndefined();
    });

    test('module-level async functions are left alone without asyncContext', async () => {
        const { code } = run(`${PRELUDE}
            var upload = async () => { await Promise.resolve(); };
            function UploadButton() { return jsx('button', {}); }
        `);
        expect(code).not.toContain('$dd_m.k()');
    });

    test('TanStack Query functions run in the context of the component calling the hook', () => {
        const { sandbox, idOf } = run(`${PRELUDE}
            var seen = [];
            var queries = [];
            function useQuery(options) { queries.push(options); }
            function fetchProfile() { seen.push(globalThis.$dd_rc.current()); }
            function useProfile() {
                return useQuery({ queryKey: ['profile'], queryFn: fetchProfile });
            }
            function ProfileForm() {
                useProfile();
                return jsx('form', {});
            }
            ProfileForm();
        `);
        // The library calls the query function later, outside any render.
        (sandbox.queries as Array<{ queryFn: () => void }>)[0].queryFn();
        expect(sandbox.seen).toEqual([
            { c: idOf('ProfileForm'), hk: idOf('useProfile'), a: undefined },
        ]);
    });

    test.each([
        ['an expression-bodied arrow', 'var cb = () => ({ a: 1 });'],
        ['nested arrows', 'var cb = () => (event) => event;'],
        ['an async arrow ending with await', 'var cb = async () => await Promise.resolve(1);'],
        [
            'nested awaits',
            'var cb = async () => await (await Promise.resolve(Promise.resolve(1)));',
        ],
        ['a default parameter value', ''],
    ])('keeps valid code for %s', (_description, statement) => {
        const { sandbox } = run(`${PRELUDE}
            function Component({ onSelect = () => 1 }) {
                ${statement}
                return jsx('div', { onSelect: onSelect });
            }
            globalThis.rendered = Component({});
        `);
        expect((sandbox.rendered as { props: { onSelect: () => number } }).props.onSelect()).toBe(
            1,
        );
    });
});

describe('React transform: synchronous callbacks', () => {
    // Stand-ins for React's hooks, declared so that the transform doesn't take them for custom hooks.
    const HOOKS_PRELUDE = `${PRELUDE}
        var seen = [];
        function probe() { seen.push(globalThis.$dd_rc.current()); }
        var react = {
            useMemo: function (factory) { return factory(); },
            useCallback: function (callback) { return callback; },
            useState: function (initial) {
                var state = { value: typeof initial === 'function' ? initial() : initial };
                return [state.value, function (next) {
                    state.value = typeof next === 'function' ? next(state.value) : next;
                }];
            },
        };
        var useMemo = react.useMemo, useCallback = react.useCallback, useState = react.useState;
    `;
    const countWrapped = (code: string) => code.split('$dd_m.i(').length - 1;

    test('callbacks that run while their component context is pushed are not wrapped', () => {
        const { sandbox, code, idOf } = run(`${HOOKS_PRELUDE}
            function List({ items }) {
                const [open, setOpen] = useState(() => { probe(); return false; });
                const total = useMemo(() => items.reduce((sum, item) => sum + item, 0), [items]);
                useEffect(() => { items.forEach(() => probe()); });
                globalThis.toggle = useCallback(() => setOpen((value) => { probe(); return !value; }));
                return jsx('ul', {
                    total: total,
                    children: items.filter((item) => item > 1).map((item) => jsx('li', { onClick: () => item })),
                });
            }
            globalThis.rendered = List({ items: [1, 2, 3] });
        `);
        // The effect, the useCallback callback and the onClick handler.
        expect(countWrapped(code)).toBe(3);
        (sandbox.effects as Array<() => void>)[0]();
        (sandbox.toggle as () => void)();
        const context = { c: idOf('List'), hk: undefined, a: undefined };
        // The initialiser, the effect's forEach callback (×3) and the updater.
        expect(sandbox.seen).toEqual([context, context, context, context, context]);
        expect((sandbox.rendered as { props: { total: number } }).props.total).toBe(6);
    });

    test('an error thrown in an unwrapped callback is tagged with the enclosing context', () => {
        const { sandbox, runtime, idOf } = run(`${HOOKS_PRELUDE}
            function Exporter({ rows }) {
                globalThis.onExport = () => rows.map((row) => { throw new Error(row); });
                return jsx('button', {});
            }
            Exporter({ rows: ['a'] });
        `);
        let error: unknown;
        try {
            (sandbox.onExport as () => void)();
        } catch (caught) {
            error = caught;
        }
        expect(runtime.tag(error)?.c).toBe(idOf('Exporter'));
    });

    test('callbacks stay wrapped where nothing pushes their context', () => {
        const { sandbox, code, idOf } = run(`${HOOKS_PRELUDE}
            function useTotals(items) {
                // A hook body doesn't push: the factory pushes the context with the hook ID.
                return useMemo(() => { probe(); return items.length; }, [items]);
            }
            function Totals({ items }) {
                useTotals(items);
                // Async callbacks run past their call, and so do generators.
                globalThis.loads = items.map(async (item) => { await Promise.resolve(); probe(); });
                items.map(function* () { yield 1; });
                return jsx('div', {});
            }
            Totals({ items: [1] });
        `);
        expect(countWrapped(code)).toBe(3);
        expect(sandbox.seen).toEqual([{ c: idOf('Totals'), hk: idOf('useTotals'), a: undefined }]);
        return Promise.all(sandbox.loads as Array<Promise<void>>).then(() => {
            expect((sandbox.seen as unknown[])[1]).toEqual({
                c: idOf('Totals'),
                hk: undefined,
                a: undefined,
            });
        });
    });

    test('functional updates stay wrapped when the setter may not be the state setter', () => {
        const { code } = run(`${HOOKS_PRELUDE}
            function Form() {
                const [value, setValue] = useState('');
                globalThis.save = (setValue) => setValue((previous) => previous);
                return jsx('form', { value: value });
            }
            class Counter extends Component {
                render() {
                    this.setState((state) => state);
                    return jsx('div', {});
                }
            }
            function Component() {}
            Form();
        `);
        // \`save\`, its updater, the class render method and its updater.
        expect(countWrapped(code)).toBe(4);
    });

    test('store selectors are not wrapped', () => {
        const { code } = run(`${HOOKS_PRELUDE}
            function useAvatarStore(selector) { return selector({ status: 'idle' }); }
            function Status() {
                const status = useAvatarStore((state) => state.status);
                return jsx('span', { children: status });
            }
            Status();
        `);
        expect(countWrapped(code)).toBe(0);
    });
});

describe('React transform: effect callbacks', () => {
    const EFFECTS_PRELUDE = `${PRELUDE}
        var React = {
            useLayoutEffect: function (callback) { effects.push(callback); },
            useInsertionEffect: function (callback) { effects.push(callback); },
        };
        var useLayoutEffect = React.useLayoutEffect;
        function Component() {}
    `;

    test('effect callbacks pass their kind to the prologue: 1 passive, 2 layout or insertion', () => {
        const { code, idOf } = run(`${EFFECTS_PRELUDE}
            function onMount() {}
            function useResize() {
                useLayoutEffect(() => {});
            }
            function Page() {
                useResize();
                useEffect(() => () => {});
                useLayoutEffect(function () {});
                React.useInsertionEffect(() => {});
                useEffect(onMount);
                return jsx('div', {});
            }
        `);
        expect(code).toContain(`$dd_m.i($dd_c,${JSON.stringify(idOf('useResize'))},2)`);
        expect(code.split('$dd_m.i($dd_c,0,1)').length - 1).toBe(1);
        expect(code.split('$dd_m.i($dd_c,0,2)').length - 1).toBe(2);
        // The cleanup is an ordinary inner function.
        expect(code.split('$dd_m.i($dd_c)').length - 1).toBe(1);
    });

    test('class render methods and commit lifecycles pass their kind', () => {
        const result = transformModule({
            code: `${EFFECTS_PRELUDE}
                class Counter extends Component {
                    componentDidMount() {}
                    componentDidUpdate() {}
                    componentWillUnmount() {}
                    onClick() {}
                    render() { return jsx('button', {}); }
                }
            `,
            modulePath: 'src/App.jsx',
            absolutePath: '/repo/src/App.jsx',
            namespace: 'test',
        })!;
        const id = JSON.stringify(result.entries.components[0].id);
        expect(result.code.split(`$dd_m.i(${id},0,2)`).length - 1).toBe(2);
        expect(result.code.split(`$dd_m.i(${id},0,3)`).length - 1).toBe(1);
        expect(result.code.split(`$dd_m.i(${id})`).length - 1).toBe(2);
    });

    test('the runtime times bodies and effects for the component, hooks included', () => {
        const clock = { now: 0 };
        const { sandbox, runtime, idOf } = run(
            `${EFFECTS_PRELUDE}
            function tick(ms) { clock.now += ms; }
            function useResize() {
                useLayoutEffect(() => { tick(2); });
            }
            function Page() {
                tick(1);
                useResize();
                useEffect(() => { tick(5); return () => tick(100); });
                return jsx('div', {});
            }
            globalThis.$dd_rc.signals.enable();
            Page();
            effects.forEach((effect) => effect());
        `,
            { globals: { clock, performance: { now: () => clock.now } } },
        );
        const signals = (
            runtime as unknown as { signals: { take: () => Record<string, unknown> } }
        ).signals.take();
        expect(signals).toEqual({
            bodies: { [idOf('Page')]: [1, 1] },
            effects: { [idOf('Page')]: [1, 5, 1, 2] },
            window: [0, 1],
        });
        expect(sandbox.effects).toHaveLength(2);
    });

    test('an async effect callback is timed once, until its first await', () => {
        const { code } = run(`${EFFECTS_PRELUDE}
            function Page() {
                useEffect(async () => { await null; });
                return jsx('div', {});
            }
        `);
        expect(code.split('$dd_m.i($dd_c,0,1)').length - 1).toBe(1);
        expect(code.split('$dd_m.i($dd_c)').length - 1).toBe(1);
    });
});

describe('React transform: runtime module', () => {
    const evaluateRuntimeModule = (pageRuntime: unknown) => {
        const sandbox: Record<string, unknown> = { $dd_rc: pageRuntime };
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        return vm.runInContext(
            `(${getRuntimeModuleCode().replace('export default ', '').replace(/;\s*$/, '')})`,
            sandbox,
        ) as Record<string, (...args: unknown[]) => unknown>;
    };

    test('ES modules import their runtime alias from the runtime module', () => {
        const result = transformModule({
            code: `import { jsx } from 'react/jsx-runtime';\nexport function App() { return jsx('div', {}); }`,
            modulePath: 'src/App.jsx',
            absolutePath: '/repo/src/App.jsx',
            namespace: 'test',
        })!;
        expect(
            result.code.startsWith(`import $dd_m from ${JSON.stringify(RUNTIME_MODULE_ID)};`),
        ).toBe(true);
        expect(result.code).not.toContain('globalThis.$dd_rc');
    });

    test('the runtime module exports the page runtime, or a no-op one when it is missing or older', () => {
        const pageRuntime = { v: 4, s: () => 'stamped' };
        expect(evaluateRuntimeModule(pageRuntime)).toBe(pageRuntime);
        for (const runtime of [undefined, { v: 3, s: () => 'stamped' }]) {
            const noop = evaluateRuntimeModule(runtime);
            const target = {};
            expect(noop.s(target, 'id')).toBe(target);
            expect(noop.r('id')).toBe(0);
        }
    });
});

describe('React transform: runtime fallback', () => {
    // Transforms `code` and runs it with `runtime` as the page's `$dd_rc`, without the snippet.
    const runWith = (code: string, runtime: Record<string, unknown> | undefined) => {
        const result = transformModule({
            code,
            modulePath: 'src/App.jsx',
            absolutePath: '/repo/src/App.jsx',
            namespace: 'test',
        })!;
        const sandbox: Record<string, unknown> = { $dd_rc: runtime };
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(result.code, sandbox);
        return sandbox;
    };

    // The runtime before `k`, `j` and `q`, as an earlier release defines it.
    const getOlderRuntime = () => ({
        v: 3,
        s: jest.fn((target: unknown) => target),
        r: jest.fn(() => 1),
        i: jest.fn(() => 1),
        h: jest.fn(),
        o: jest.fn(),
        u: jest.fn((_token: number, value: unknown) => value),
        x: jest.fn(),
        current: jest.fn(),
        tag: jest.fn(),
    });

    test.each([
        { description: 'no runtime', getRuntime: () => undefined },
        { description: 'an older runtime', getRuntime: getOlderRuntime },
    ])('should run instrumented code with $description on the page', ({ getRuntime }) => {
        const runtime = getRuntime();
        const sandbox = runWith(
            `${PRELUDE}
            var queries = [];
            function useQuery(options) { queries.push(options); }
            function FeedPage() {
                useQuery({ queryKey: ['feed'], queryFn: () => 'entries' });
                useEffect(() => { globalThis.effectRan = true; });
                return jsx('div', {});
            }
            globalThis.rendered = FeedPage();
        `,
            runtime,
        );
        expect(sandbox.rendered).toEqual({ type: 'div', props: {} });
        (sandbox.effects as Array<() => void>)[0]();
        expect(sandbox.effectRan).toBe(true);
        expect((sandbox.queries as Array<{ queryFn: () => string }>)[0].queryFn()).toBe('entries');
        const calledMethods = Object.entries(runtime ?? {}).filter(
            ([, method]) => jest.isMockFunction(method) && method.mock.calls.length > 0,
        );
        expect(calledMethods).toEqual([]);
    });
});

describe('React transform: library components', () => {
    const LIBRARY_CODE = `
        import { createContext, useContext } from 'react';
        const ThemeContext = createContext('light');
        export function useTheme() { return useContext(ThemeContext); }
        export function Button({ children }) { useTheme(); return <button>{children}</button>; }
    `;

    test('components, hooks and contexts of another package are flagged with it', () => {
        const result = transformModule({
            code: LIBRARY_CODE,
            modulePath: 'ui/src/Button.jsx',
            absolutePath: '/repo/ui/src/Button.jsx',
            namespace: 'test',
            library: '@acme/ui',
        })!;
        expect(result.entries.components.map((entry) => entry.library)).toEqual(['@acme/ui']);
        expect(result.entries.hooks.map((entry) => entry.library)).toEqual(['@acme/ui']);
        expect(result.entries.contexts.map((entry) => entry.library)).toEqual(['@acme/ui']);
        const buttonId = result.entries.components[0].id;
        expect(result.code).toContain(`.s(Button, ${JSON.stringify(buttonId)}, 2)`);
    });

    test('app components carry no library flag', () => {
        const result = transformModule({
            code: LIBRARY_CODE,
            modulePath: 'src/Button.jsx',
            absolutePath: '/repo/src/Button.jsx',
            namespace: 'test',
        })!;
        expect(result.entries.components[0]).not.toHaveProperty('library');
        expect(result.code).toContain(
            `.s(Button, ${JSON.stringify(result.entries.components[0].id)});`,
        );
    });
});

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { parse } from '@babel/parser';
import vm from 'vm';

import { getReactRuntimeSnippet } from './runtime';
import { transformModule } from './transform';

type Context = { c: string; hk?: string; a?: number } | undefined;
type Runtime = { current: () => Context; tag: (error: unknown) => Context };

// Transforms `code` and runs it with the injected runtime, returning the sandbox's globals.
const run = (code: string, options: { asyncContext?: boolean } = {}) => {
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

    const sandbox: Record<string, unknown> = {};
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

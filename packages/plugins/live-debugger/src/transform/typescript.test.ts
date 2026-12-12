// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getEsbuildTransformOptions } from '@dd/tests/_jest/helpers/transformInvariants';
import { transformSync } from 'esbuild';
import { runInNewContext } from 'vm';

import type { DecoratorSyntax } from '../types';

import { transformCode } from './index';
import type { TransformOptions } from './index';

// esbuild builds hand the transform TypeScript as written, and don't make top-level `this`
// undefined.
const BASE_OPTIONS: Omit<TransformOptions, 'code' | 'filePath' | 'decorators'> = {
    repositoryRoot: '/',
    honorSkipComments: false,
    functionTypes: undefined,
    namedOnly: false,
    exceptionReplay: false,
    hasUndefinedTopLevelThis: false,
};

type RegisteredFunction = (x: number) => unknown;

interface ModuleRun {
    // What esbuild warns about when it builds the module.
    warnings: string[];
    // What each function the module registered returns for 21.
    results: unknown[];
    // The entries and exits the hooks saw while the test called those functions.
    entryCount: number;
    exitCount: number;
}

// Builds a TypeScript module the way an esbuild build does, which throws on what esbuild rejects,
// then runs it with every probe on. The module hands the functions under test to `register`, and
// the test calls each of them.
const runModule = (code: string, filePath: string, decorators: DecoratorSyntax): ModuleRun => {
    const transformOptions = getEsbuildTransformOptions({
        filePath,
        experimentalDecorators: decorators === 'legacy',
    });
    const compiled = transformSync(code, {
        ...transformOptions,
        format: 'cjs',
        // Node doesn't run decorators yet, and Node 22 doesn't run `using` declarations.
        target: 'es2022',
    });

    const registered: RegisteredFunction[] = [];
    const run: ModuleRun = {
        warnings: compiled.warnings.map((warning) => warning.text),
        results: [],
        entryCount: 0,
        exitCount: 0,
    };
    const moduleObject = { exports: {} };
    const sandbox = {
        module: moduleObject,
        exports: moduleObject.exports,
        // So the module's `using` declarations look up the `Symbol.dispose` of the realm where
        // `disposable` creates its objects. Node 22 doesn't define it in other realms.
        Symbol,
        register: (fn: RegisteredFunction) => {
            registered.push(fn);
            return fn;
        },
        callRegistered: () => {
            run.entryCount = 0;
            run.exitCount = 0;
            run.results = registered.map((fn) => fn(21));
        },
        decorate: () => () => undefined,
        mixin: () => class {},
        Base: class {},
        disposable: () => ({ [Symbol.dispose]: () => undefined }),
        React: {
            createElement: (type: unknown, props: unknown, ...children: unknown[]) => {
                return { type, props, children };
            },
        },
        $dd_probes: () => ['probe'],
        $dd_entry: () => {
            run.entryCount++;
            return {};
        },
        $dd_return: (handle: unknown, value: unknown) => {
            run.exitCount++;
            return value;
        },
        $dd_throw: () => {
            run.exitCount++;
        },
    };

    // A transform regression can turn a loop into an infinite one; fail instead of hanging.
    runInNewContext(`${compiled.code}\ncallRegistered();`, sandbox, { timeout: 1_000 });
    return run;
};

// Places for a function in a TypeScript module, where `this`, the scope or the code around the
// function differ. esbuild rejects code in some of them that Babel's parser accepts, such as
// `this` in a namespace. `__FN__` stands for the function, which `register` hands to the test.
const CONTEXTS = [
    { description: 'a module', code: 'export const f = register(__FN__);' },
    {
        description: 'a namespace',
        code: 'export namespace N { export const f = register(__FN__); }',
    },
    { description: 'a namespace with a dotted name', code: 'namespace A.B { register(__FN__); }' },
    { description: 'a namespace declared with module', code: 'module M { register(__FN__); }' },
    {
        description: 'a namespace merged with a function',
        code: 'function M() {} namespace M { register(__FN__); }',
    },
    {
        description: 'a namespace merged with a class',
        code: 'class M {} namespace M { register(__FN__); }',
    },
    {
        description: 'a namespace merged with an enum',
        code: 'enum M { A } namespace M { register(__FN__); }',
    },
    { description: 'an enum member', code: 'enum E { A = register(__FN__).length }' },
    {
        description: 'a function in a namespace',
        code: 'namespace N { function g() { register(__FN__); } g(); }',
    },
    { description: 'a class field', code: 'class C { f = register(__FN__); } new C();' },
    { description: 'a static class field', code: 'class C { static f = register(__FN__); }' },
    { description: 'a static block', code: 'class C { static { register(__FN__); } }' },
    {
        description: 'an auto-accessor',
        code: 'class C { accessor f = register(__FN__); } new C();',
    },
    {
        description: 'a class field in a namespace',
        code: 'namespace N { class C { f = register(__FN__); } new C(); }',
    },
    {
        description: 'a member decorator in a namespace',
        code: 'namespace N { class C { @decorate(register(__FN__)) m() {} } }',
    },
    {
        description: 'a class decorator in a namespace',
        code: 'namespace N { @decorate(register(__FN__)) class C {} }',
    },
    {
        description: 'a parameter decorator in a namespace',
        code: 'namespace N { class C { m(@decorate(register(__FN__)) x: number) { return x; } } }',
    },
    {
        description: 'a computed member key in a namespace',
        code: 'namespace N { class C { [String(register(__FN__).length)]() {} } }',
    },
    {
        description: 'an extends clause in a namespace',
        code: 'namespace N { class C extends mixin(register(__FN__)) {} }',
    },
    {
        description: 'a parameter default in a namespace',
        code: 'namespace N { function g(cb = register(__FN__)) { return cb; } g(); }',
    },
    {
        description: 'a constructor with parameter properties',
        code: 'class C { constructor(private readonly y: number) { register(__FN__); } } new C(1);',
    },
    {
        description: 'a derived constructor with parameter properties',
        code: 'class D extends Base { constructor(public y: number) { super(); register(__FN__); } } new D(1);',
    },
    {
        description: 'a parameter default of a derived constructor, called before super()',
        code: 'class D extends Base { constructor(cb = register(__FN__), early = cb(1)) { super(); } } new D();',
    },
    {
        description: 'a parameter decorator of a derived constructor',
        code: 'class D extends Base { constructor(@decorate(register(__FN__)) y: number) { super(); } } new D(1);',
    },
    { description: 'an object method', code: 'const o = { m() { register(__FN__); } }; o.m();' },
    {
        description: 'a block with a using declaration',
        code: '{ using resource = disposable(); register(__FN__); }',
    },
];

// Contexts with the decorators of the TC39 proposal, which can't decorate parameters.
const MODERN_DECORATOR_CONTEXTS = [
    {
        description: 'a member decorator in a namespace',
        code: 'namespace N { class C { @decorate(register(__FN__)) m() {} } }',
    },
    {
        description: 'an auto-accessor decorator in a namespace',
        code: 'namespace N { class C { @decorate(register(__FN__)) accessor value = 1; } }',
    },
    {
        description: 'a class decorator in a namespace',
        code: 'namespace N { @decorate(register(__FN__)) class C {} }',
    },
];

const TSX_CONTEXTS = [
    { description: 'a module', code: 'export const f = register(__FN__);' },
    {
        description: 'a namespace',
        code: 'export namespace N { export const f = register(__FN__); }',
    },
    {
        description: 'a JSX attribute',
        code: 'export const element = <button onClick={register(__FN__)} />;',
    },
    { description: 'a JSX child', code: 'export const element = <ul>{register(__FN__)}</ul>;' },
];

// Functions with TypeScript syntax where the transform adds code: in the parameters, at the start
// of the body and at each return. Each one doubles its argument.
const FUNCTIONS = [
    { description: 'an arrow function', code: '(x: number): number => x * 2' },
    {
        description: 'an arrow function with a typed local',
        code: '(x: number): number => { const doubled: number = x * 2; return doubled; }',
    },
    {
        description: 'a generic arrow function with a constraint',
        code: '<T extends number>(x: T): number => x * 2',
    },
    {
        description: 'an arrow function with non-null and as assertions',
        code: '(x?: number) => (x! * 2) as number',
    },
    {
        description: 'an arrow function returning an object that satisfies a type',
        code: '(x: number) => ({ doubled: x * 2 }) satisfies object',
    },
    {
        description: 'a function with a this parameter',
        code: 'function (this: unknown, x: number): number { return x * 2; }',
    },
    {
        description: 'a function with a destructured parameter with a type and a default',
        code: 'function (x: number, { factor }: { factor: number } = { factor: 2 }) { return x * factor; }',
    },
    {
        description: 'an arrow function with a local enum',
        code: '(x: number) => { enum Factor { Double = 2 } return x * Factor.Double; }',
    },
    {
        description: 'an arrow function with a definite assignment',
        code: '(x: number) => { let doubled!: number; doubled = x * 2; return doubled; }',
    },
    {
        description: 'an arrow function with a using declaration',
        code: '(x: number) => { using resource = disposable(); return x * 2; }',
    },
];

// Syntax that only TypeScript files without JSX allow.
const TYPESCRIPT_ONLY_FUNCTIONS = [
    { description: 'a generic arrow function', code: '<T>(x: T): number => Number(x) * 2' },
    {
        description: 'an arrow function with an angle-bracket type assertion',
        code: '(x: unknown) => <number>x * 2',
    },
];

const TSX_ONLY_FUNCTIONS = [
    {
        description: 'a generic arrow function with a trailing comma',
        code: '<T,>(x: T): number => Number(x) * 2',
    },
    { description: 'an arrow function returning JSX', code: '(x: number) => <li>{x * 2}</li>' },
];

interface Snippet {
    description: string;
    code: string;
}

const combine = (
    contexts: Snippet[],
    functions: Snippet[],
    filePath: string,
    decorators: DecoratorSyntax,
) => {
    return contexts.flatMap((context) => {
        return functions.map((fn) => {
            const code = context.code.replace('__FN__', () => fn.code);
            return {
                description: `${fn.description} in ${context.description}`,
                code,
                filePath,
                decorators,
            };
        });
    });
};

describe('transformCode on TypeScript', () => {
    describe('parser', () => {
        const cases = [
            {
                description: 'an angle-bracket type assertion in a .ts file',
                filePath: '/src/convert.ts',
                code: 'export const toNumber = (x: unknown) => <number>x;',
            },
            {
                description: 'an angle-bracket type assertion in a .mts file',
                filePath: '/src/convert.mts',
                code: 'export const toNumber = (x: unknown) => <number>x;',
            },
            {
                description: 'an angle-bracket type assertion in a .cts file',
                filePath: '/src/convert.cts',
                code: 'export const toNumber = (x: unknown) => <number>x;',
            },
            {
                description: 'an angle-bracket type assertion in a .TS file with a query',
                filePath: '/src/CONVERT.TS?raw',
                code: 'export const toNumber = (x: unknown) => <number>x;',
            },
            {
                description: 'JSX in a .tsx file',
                filePath: '/src/Total.tsx',
                code: 'export const Total = (props: { n: number }) => <b>{props.n}</b>;',
            },
            {
                description: 'JSX in a .jsx file',
                filePath: '/src/Total.jsx',
                code: 'export const Total = (props) => <b>{props.n}</b>;',
            },
            {
                description: 'JSX in a .js file',
                filePath: '/src/Total.js',
                code: 'export const Total = (props) => <b>{props.n}</b>;',
            },
            {
                description: 'using declarations',
                filePath: '/src/read.ts',
                code: 'export async function read() { using a = open(); await using b = open(); return [a, b]; }',
            },
            {
                description: 'import attributes',
                filePath: '/src/config.ts',
                code: "import config from './config.json' with { type: 'json' }; export const get = () => config;",
            },
            {
                description: 'TypeScript in the script of a Vue component',
                filePath: '/src/Cart.vue?vue&type=script&lang.ts',
                code: 'export const total = (items: number[]): number => items.length;',
            },
        ];

        test.each(cases)('should read $description', ({ filePath, code }) => {
            const result = transformCode({ ...BASE_OPTIONS, code, filePath, decorators: 'legacy' });

            expect(result.instrumentedCount).toBe(1);
        });
    });

    // Cover each kind of place with each kind of function, so a new one of either is checked
    // against all of the other kind. The code must build with esbuild and run as it did.
    describe('functions in TypeScript contexts', () => {
        const cases = [
            ...combine(
                CONTEXTS,
                [...FUNCTIONS, ...TYPESCRIPT_ONLY_FUNCTIONS],
                '/src/module.ts',
                'legacy',
            ),
            ...combine(
                MODERN_DECORATOR_CONTEXTS,
                [...FUNCTIONS, ...TYPESCRIPT_ONLY_FUNCTIONS],
                '/src/module.ts',
                'modern',
            ),
            ...combine(
                TSX_CONTEXTS,
                [...FUNCTIONS, ...TSX_ONLY_FUNCTIONS],
                '/src/view.tsx',
                'legacy',
            ),
        ];

        test.each(cases)(
            'should build and run $description in $filePath with $decorators decorators',
            ({ code, filePath, decorators }) => {
                const result = transformCode({ ...BASE_OPTIONS, code, filePath, decorators });
                const before = runModule(code, filePath, decorators);
                const after = runModule(result.code, filePath, decorators);

                expect(result.failedCount).toBe(0);
                expect(before.results.length).toBeGreaterThan(0);
                expect(after.warnings).toEqual(before.warnings);
                expect(after.results).toEqual(before.results);
                expect(after.entryCount).toBe(after.results.length);
                expect(after.exitCount).toBe(after.entryCount);
            },
        );
    });
});

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { parse } from '@babel/parser';
import type { ParserPlugin } from '@babel/parser';
import { countAnnotatedCalls } from '@dd/tests/_jest/helpers/transformInvariants';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { transformSync } from 'esbuild';
import { runInNewContext } from 'vm';

import { hashFunctionId } from './functionId';
import { transformCode } from './index';
import type { TransformOptions, TransformResult } from './index';

// The probe call that starts the body of the function with this readable ID.
const probeCall = (readableId: string) => `$dd_probes('${hashFunctionId(readableId)}')`;

const BASE_OPTIONS: Omit<TransformOptions, 'code'> = {
    filePath: '/src/utils.ts',
    repositoryRoot: '/',
    honorSkipComments: false,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: false,
    hasUndefinedTopLevelThis: false,
};

describe('transformCode', () => {
    describe('pre-filter', () => {
        it('should skip files with no function syntax', () => {
            const code = 'export const FOO = 42; export type Bar = string;';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.totalFunctions).toBe(0);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });

        it('should skip files with unsupported imports', () => {
            const code = 'import x from "foo?worker"; function f() { return 1; }';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedFileCount).toBe(1);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });

        it('should pass pre-filter for files containing only object-literal methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const obj = { method() { return 1; } };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.totalFunctions).toBe(1);
            expect(result.code).toContain('$dd_probes');
        });

        it('should pass pre-filter for class with no instrumentable methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { x = 1; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.totalFunctions).toBe(0);
            expect(result.skippedFileCount).toBe(0);
            expect(result.code).toBe('class Foo { x = 1; }');
            expect(result.map).toBeUndefined();
        });
    });

    describe('named functions', () => {
        it('should instrument a named function', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.totalFunctions).toBe(1);
            expect(result.code).toContain('$dd_probes');
            expect(result.code).toContain('$dd_entry');
            expect(result.code).toContain('$dd_return');
            expect(result.code).toContain('$dd_throw');
            expect(result.map).toBeDefined();
        });

        it('should wrap return values with comma expression', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            // The return arg should be wrapped: ($dd_rv0 = a + b, probe ? $dd_return(...) : $dd_rv0)
            expect(result.code).toContain('($dd_rv0 = a + b');
        });

        it('should produce valid output for semicolonless final return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a,b){return a+b}',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('($dd_rv0 = a+b');
        });

        it('should produce valid output for semicolonless return with trailing space', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('($dd_rv0 = a + b');
        });

        it('should handle return without argument', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function noop() { return; }',
            });

            expect(result.instrumentedCount).toBe(1);
            // return; should have a preceding $dd_return call without a return value
            expect(result.code).toContain('if ($dd_p0) $dd_return($dd_p0); return;');
        });

        it('should preserve sequence expression semantics in return statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { let a = 0; return (a = 2), a + 10; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('return ($dd_rv0 = ((a = 2), a + 10),');
            expect(runTransformedFunction(result.code)).toBe(12);
        });

        it('should preserve all sequence expression side effects in return statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { const log = []; return log.push(1), log.push(2), log.length; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain(
                'return ($dd_rv0 = (log.push(1), log.push(2), log.length),',
            );
            expect(runTransformedFunction(result.code)).toBe(2);
        });
    });

    describe('arrow functions', () => {
        it('should instrument arrow expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('$dd_probes');
            expect(result.code).toContain('const $dd_rv0 = ');
            expect(result.code).toContain('return $dd_rv0;');
        });

        it('should instrument arrow block body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = (x) => { return x + 1; };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('$dd_probes');
            expect(result.code).toContain('($dd_rv0 = x + 1');
        });

        it('should preserve comma operator semantics in arrow expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => (sideEffect(), value);',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('const $dd_rv0 = (sideEffect(), value);');
        });

        it('should instrument arrow expression body wrapped in nested parentheses', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => ((1));',
            });

            expect(result.instrumentedCount).toBe(1);
            const syntaxError = validateSyntax(result.code, '/src/utils.ts');
            expect(syntaxError).toBeNull();
        });

        it('should instrument arrow object expression body wrapped in nested parentheses', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => (({a: 1}));',
            });

            expect(result.instrumentedCount).toBe(1);
            const syntaxError = validateSyntax(result.code, '/src/utils.ts');
            expect(syntaxError).toBeNull();
        });

        it('should not access derived constructor this before super in arrow expression bodies', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    super(items.map((x) => x * 2));',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('constructor(items) {let $dd_t;');
            expect(result.code).toContain('super(items.map((x) => {');
            expect(result.code).toContain('$dd_entry($dd_p0, $dd_t, {x})');
            expect(result.code).toContain('$dd_return($dd_p0, $dd_rv0, void 0, void 0, $dd_t)');
            expect(result.code).toContain('$dd_throw($dd_p0, $dd_e, void 0, $dd_t)');
            expect(result.code).not.toContain('this');
        });

        it('should handle arrow expression bodies that are super calls', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {',
                    '    const init = () => super(args);',
                    '    init();',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('const $dd_rv0 = ($dd_t = super(args));');
            expect(result.code).not.toContain('=> ($dd_t = {');
        });

        it('should keep direct this capture for arrows outside derived constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('$dd_entry($dd_p0, this, {x})');
            expect(result.code).not.toContain('let $dd_t');
        });

        it('should keep direct this capture for function expressions in derived constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    const double = function(x) { return x * 2; };',
                    '    super(items.map(double));',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain('$dd_entry($dd_p0, this, {x})');
            expect(result.code).not.toContain('let $dd_t');
        });

        it('should pass void 0 for arrows in the parameters of a derived constructor', () => {
            // The alias the body declares is out of scope there.
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(compare = (a, b) => a - b) {',
                    '    super();',
                    '    this.compare = compare;',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('$dd_entry($dd_p0, void 0, {a, b})');
            expect(result.code).not.toContain('let $dd_t');
        });
    });

    describe('receiver', () => {
        // $dd_entry and $dd_catch always get the receiver. $dd_return and $dd_throw only get it
        // again when it's the this alias; see 'arguments and receiver at exit'.
        const HOOK_CALL_PATTERN = /\$dd_(?:entry|catch)\(/g;
        // The receiver follows the probe in $dd_entry and the exception in $dd_catch.
        const RECEIVER_PATTERN =
            /\$dd_entry\(\$dd_p\d+, ([^,)]+)|\$dd_catch\('[^']*', \$dd_e, ([^,)]+)/g;
        const getReceivers = (code: string) => {
            const matches = code.matchAll(RECEIVER_PATTERN);
            return Array.from(matches, (match) => match.slice(1).find(Boolean));
        };
        // Compile the code as esbuild compiles TypeScript. Unlike Babel's parser, it rejects
        // `this` in the body of a TypeScript namespace or enum.
        const compileWithEsbuild = (code: string) => {
            return transformSync(code, {
                loader: 'ts',
                tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
            });
        };

        const cases = [
            {
                description: 'pass void 0 for an arrow at the top level of an ES module',
                code: 'export const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: true,
                expected: 'void 0',
            },
            {
                description:
                    'pass void 0 for an arrow in an object at the top level of an ES module',
                code: 'export const actions = { load: async ({ commit }, id) => { if (!id) return; commit(id); } };',
                hasUndefinedTopLevelThis: true,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for arrows nested in a top-level arrow of an ES module',
                code: 'export const add = (a) => (b) => a + b;',
                hasUndefinedTopLevelThis: true,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in the extends clause of an ES module class',
                code: 'export class C extends mixin((x) => x * 2) {}',
                hasUndefinedTopLevelThis: true,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow with a local variable named undefined',
                code: 'export const read = (x) => { const undefined = x; return undefined; };',
                hasUndefinedTopLevelThis: true,
                expected: 'void 0',
            },
            {
                description:
                    'pass this for an arrow at the top level of an ES module in other bundlers',
                code: 'export const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow at the top level of a script',
                code: 'const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for a function declaration in an ES module',
                code: 'export function double(x) { return x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for a function and the arrow in it in an ES module',
                code: 'export function make() { return (x) => x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description:
                    'pass this for a function and the arrow in its parameters in an ES module',
                code: 'export function sort(items, compare = (a, b) => a - b) { return items.sort(compare); }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an object method and the arrow in it in an ES module',
                code: 'export const o = { make() { return (x) => x * 2; } };',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a class field of an ES module',
                code: 'export class C { handler = (x) => x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a static block of an ES module',
                code: 'export class C { static { register((x) => x * 2); } }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description:
                    'pass this for an arrow in the parameters of a function in the parameters of a derived constructor',
                code: 'export class B extends A { constructor(make = function (cb = (x) => x) { return cb; }) { super(); } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description:
                    'pass the this alias for an arrow in a derived constructor of an ES module',
                code: 'export class B extends A { constructor(items) { super(items.map((x) => x * 2)); } }',
                hasUndefinedTopLevelThis: true,
                expected: '$dd_t',
            },
            // esbuild builds, which leave hasUndefinedTopLevelThis off, reject `this` in
            // TypeScript namespace and enum bodies.
            {
                description: 'pass void 0 for an arrow in a TypeScript namespace',
                code: 'export namespace Cursor { export const update = (value: number): void => { render(value); }; }',
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in a namespace with a dotted name',
                code: 'namespace A.B { export const double = (x: number) => x * 2; }',
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in a namespace declared with module',
                code: 'module M { export const double = (x: number) => x * 2; }',
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in an enum member',
                code: 'enum E { A = (() => 1)() }',
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in a member decorator in a namespace',
                code: 'namespace N { export class C { @Type(() => Number) count = 0; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass void 0 for an arrow in a computed member key in a namespace',
                code: "namespace N { export class C { [key(() => 'k')] = 0; } }",
                hasUndefinedTopLevelThis: false,
                expected: 'void 0',
            },
            {
                description: 'pass this for a function in a namespace and the arrow in it',
                code: 'namespace N { export function make() { return (x: number) => x * 2; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a class field in a namespace',
                code: 'namespace N { export class C { handler = (x: number) => x * 2; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
        ];

        test.each(cases)('should $description', ({ code, hasUndefinedTopLevelThis, expected }) => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                exceptionReplay: true,
                hasUndefinedTopLevelThis,
            });
            const hookCalls = result.code.match(HOOK_CALL_PATTERN) ?? [];
            const receivers = getReceivers(result.code);
            const distinctReceivers = new Set(receivers);

            expect(() => compileWithEsbuild(result.code)).not.toThrow();
            expect(result.instrumentedCount).toBeGreaterThan(0);
            expect(receivers).toHaveLength(hookCalls.length);
            expect(distinctReceivers).toEqual(new Set([expected]));
        });

        // A function binds `this` in its body, but not in its key or decorators. It binds it in its
        // parameters too, but esbuild rejects it there in a namespace.
        const functionCases = [
            {
                description: 'a parameter decorator',
                code: 'namespace N { export class C { m(@Inject(() => X) x: X) { return x; } } }',
            },
            {
                description: 'a computed method key',
                code: "namespace N { export const o = { [key(() => 'k')]() { return 1; } }; }",
            },
            {
                description: 'a default parameter value',
                code: 'namespace N { export function sort(items: number[], compare = (a: number, b: number) => a - b) { return items.sort(compare); } }',
            },
        ];

        test.each(functionCases)(
            'should pass void 0 for an arrow in $description in a namespace, and this for the function',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });
                const receivers = getReceivers(result.code);

                expect(() => compileWithEsbuild(result.code)).not.toThrow();
                expect(receivers).toEqual(['void 0', 'this']);
            },
        );
    });

    describe('nested functions', () => {
        const nestedSyntaxCases = [
            {
                description: 'nested function declarations',
                code: 'function outer(a) { function inner(b) { return b; } return inner(a); }',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'arrow returning named function expression',
                code: 'const make = (dep) => function named() { return dep; };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'arrow returning named function expression',
                code: 'const make = (dep) => function named() { return dep; };',
                namedOnly: true,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'exported arrow returning function expression with inner declaration',
                code: 'export const remarkSymbol = (o) => function remarkSymbolPlugin() { const d = o; function add(){ d; } add(); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'exported arrow returning function expression with inner declaration',
                code: 'export const remarkSymbol = (o) => function remarkSymbolPlugin() { const d = o; function add(){ d; } add(); };',
                namedOnly: true,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'triple-nested function expression callback',
                code: 'const build = (n) => function useThing() { return cb(function record(){ size(n); }, []); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'triple-nested function expression callback',
                code: 'const build = (n) => function useThing() { return cb(function record(){ size(n); }, []); };',
                namedOnly: true,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'nested arrow expression bodies',
                code: 'const f = (x) => (y) => x + y;',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'curried arrow expression body with anonymous inner arrow skipped',
                code: 'const f = (a) => (b) => a + b;',
                namedOnly: true,
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 2,
            },
            {
                description: 'block-body arrow returning an expression-body arrow',
                code: 'export const make = (cond) => { return () => cond ? a() : b(); };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'function declaration returning an expression-body arrow',
                code: 'export function build(x) { const y = x + 1; return () => y > 0 ? pos(y) : neg(y); }',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'block-body arrow returning an expression-body arrow with JSX mapping',
                code: 'type Row = { id: string }; export const C = (rows: Row[]) => { const n = rows.length; return () => rows.map((r) => <li key={r.id}>{n}</li>); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'block-body arrow returning a block-body arrow',
                code: 'export const make = (cond) => { return () => { return cond ? a() : b(); }; };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow abutting the closing paren',
                code: 'const f = (a) => ((b) => a + b);',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow abutting the closing paren (namedOnly)',
                code: 'const f = (a) => ((b) => a + b);',
                namedOnly: true,
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 2,
            },
            {
                description: 'double-parenthesized inner arrow',
                code: 'const f = (a) => (((b) => a + b));',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'nested parenthesized curried arrows',
                code: 'const f = (a) => ((b) => ((c) => a + b + c));',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'parenthesized inner arrow returning JSX',
                code: 'const f = (a) => ((b) => <li>{a}{b}</li>);',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow returning a parenthesized object',
                code: 'const f = (a) => ((b) => ({ sum: a + b }));',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
        ];

        // Some cases have JSX, which only parses in a TSX file among TypeScript files.
        test.each(nestedSyntaxCases)(
            'should produce valid output for $description with namedOnly $namedOnly',
            ({ code, namedOnly, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    filePath: '/src/component.tsx',
                    namedOnly,
                });

                const syntaxError = validateSyntax(result.code, '/src/component.tsx');
                const probeMatches = result.code.match(/\$dd_probes\(/g);
                expect(syntaxError).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(probeMatches?.length).toBe(expectedInstrumentedCount);
                expect(result.code).toContain('$dd_return');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('parenthesized arrow bodies with comments', () => {
        // The wrapper-paren scanner must skip comments; a stray paren inside a
        // comment must not be mistaken for a wrapping paren, otherwise removal
        // misaligns and produces invalid JavaScript.
        const commentCases = [
            'const f = () => (/* ( */ x);',
            'const f = () => (x /* ) */);',
            'const f = () => (/* ( */ (x));',
            'const f = () => ((x) /* ) */);',
            'const f = () => (\n  // returns (something)\n  value\n);',
            'const f = () => (/* le(ading */ (y) /* trai)ling */);',
            // A regex/division `/` inside the body must not be treated as a
            // comment start by the wrapper-paren scanner.
            'const f = () => (/[)(]/);',
            'const f = () => (/[)(]/g.test(x) ? a : b);',
        ];

        test.each(commentCases.map((code) => ({ code })))(
            'should produce valid output for $code',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(1);
                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.code).toContain('$dd_return');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('annotation comments', () => {
        // Bundlers only honor a PURE annotation directly in front of a call or `new`,
        // or in front of the parens around one.
        const annotationCases = [
            {
                description: 'a returned call',
                code: 'function f() { return /* @__PURE__ */ make(1); }',
            },
            {
                description: 'a returned call on its own line',
                code: 'function f() {\n  return (\n    /* @__PURE__ */ make(1)\n  );\n}',
            },
            {
                description: 'an arrow expression body',
                code: 'const f = () => /* @__PURE__ */ make(1);',
            },
            {
                description: 'a parenthesized arrow expression body',
                code: 'const f = () => (/* @__PURE__ */ make(1));',
            },
            {
                description: 'a new expression annotated with #__PURE__',
                code: 'const f = () => /*#__PURE__*/ new Make(1);',
            },
            {
                description: 'a returned call annotated in front of its parens',
                code: 'function f() { return /* @__PURE__ */ (make(1)); }',
            },
            {
                description: 'an arrow expression body annotated in front of its parens',
                code: 'const f = () => /* @__PURE__ */ ((make(1)));',
            },
        ];

        test.each(annotationCases)('should keep the annotation on $description', ({ code }) => {
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.instrumentedCount).toBe(1);
            expect(countAnnotatedCalls(code)).toBe(1);
            expect(countAnnotatedCalls(result.code)).toBe(1);
        });

        // The parens move into the assignment with the comment, so it still holds the
        // value of the whole sequence instead of its first element.
        it('should wrap a comment in front of returned parens together with them', () => {
            const code = 'function f() { const x = 1; return /* note */ (x + 1, x + 2); }';
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.code).toContain('return ($dd_rv0 = (/* note */ (x + 1, x + 2)),');
            expect(runTransformedFunction(result.code)).toBe(3);
        });
    });

    describe('async functions', () => {
        const asyncCases = [
            {
                description: 'async function declaration with await',
                code: 'async function f(a) { return await g(a); }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow expression body',
                code: 'const f = async (a) => await g(a);',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow with unparenthesized param',
                code: 'const f = async a => a;',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow block body',
                code: 'const f = async (a) => { return await g(a); };',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow with parenthesized object body',
                code: 'const f = async (a) => ({ v: await g(a) });',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async object method',
                code: 'const o = { async m(a) { return await g(a); } };',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async class method',
                code: 'class C { async m(a) { return await g(a); } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'curried async arrow with parenthesized inner arrow',
                code: 'const f = async (a) => ((b) => a + b);',
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
        ];

        test.each(asyncCases)(
            'should produce valid output for $description',
            ({ code, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(result.code).toContain('$dd_probes');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('accessors and static members', () => {
        const accessorCases = [
            {
                description: 'class getter',
                code: 'class C { get x() { return this._x; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'class setter',
                code: 'class C { set x(v) { this._x = v; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'object getter and setter',
                code: 'const o = { get x() { return 1; }, set x(v) { this._x = v; } };',
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'static method',
                code: 'class C { static m(a) { return a; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'static block alongside a method',
                code: 'class C { static { init(); } m() { return 1; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
        ];

        test.each(accessorCases)(
            'should produce valid output for $description',
            ({ code, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('decorators', () => {
        const LEGACY_PLUGINS: ParserPlugin[] = ['jsx', 'typescript', 'decorators-legacy'];
        const MODERN_PLUGINS: ParserPlugin[] = [
            'jsx',
            'typescript',
            'decorators',
            'decoratorAutoAccessors',
        ];

        function parseError(code: string, plugins: ParserPlugin[]): string | null {
            try {
                parse(code, {
                    sourceType: 'unambiguous',
                    plugins,
                    sourceFilename: '/src/utils.ts',
                });
                return null;
            } catch (e: unknown) {
                return e instanceof Error ? e.message : String(e);
            }
        }

        // TypeScript `experimentalDecorators` style, including parameter decorators.
        const LEGACY_DECORATED = [
            '@Component({ selector: "app" })',
            'export class AppComponent {',
            '  @Input() title = "";',
            '  constructor(@Inject(TOKEN) private svc: Svc) {}',
            '  @HostListener("click")',
            '  onClick() { return this.title; }',
            '}',
        ].join('\n');

        // TC39 Stage 3 style, including an `accessor` auto-accessor field.
        const MODERN_DECORATED = [
            'class Counter {',
            '  @logged accessor count = 0;',
            '  @logged increment() { return (this.count += 1); }',
            '}',
        ].join('\n');

        it('parses and instruments legacy decorators by default', () => {
            const result = transformCode({ ...BASE_OPTIONS, code: LEGACY_DECORATED });

            expect(result.instrumentedCount).toBeGreaterThanOrEqual(1);
            expect(parseError(result.code, LEGACY_PLUGINS)).toBeNull();
            expect(result.code).toContain('$dd_probes');
            expect(result.code).toContain('catch($dd_e)');
        });

        it('parses and instruments modern decorators when decorators is "modern"', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: MODERN_DECORATED,
                decorators: 'modern',
            });

            expect(result.instrumentedCount).toBeGreaterThanOrEqual(1);
            expect(parseError(result.code, MODERN_PLUGINS)).toBeNull();
            expect(result.code).toContain('$dd_probes');
            expect(result.code).toContain('catch($dd_e)');
        });

        it('cannot parse legacy parameter decorators under modern mode', () => {
            // Documents why the option exists: the two decorator grammars are
            // mutually exclusive. A file the plugin can't parse throws here and
            // is caught (and skipped) one level up in the plugin handler.
            expect(() =>
                transformCode({ ...BASE_OPTIONS, code: LEGACY_DECORATED, decorators: 'modern' }),
            ).toThrow();
        });
    });

    describe('skipping', () => {
        it('should skip generators', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function* gen() { yield 1; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedUnsupportedCount).toBe(1);
        });

        it('should skip constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { constructor() { this.x = 1; } method() { return this.x; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
        });

        // The probe guard reads `globalThis.$dd_probes`, which these bindings would shadow.
        const globalThisBindingCases = [
            {
                description: 'a globalThis parameter',
                code: 'function f(globalThis) { return 1; }',
            },
            {
                description: 'a globalThis variable in its own body',
                code: 'function f() { const globalThis = {}; return 1; }',
            },
            {
                description: 'a module-level globalThis variable',
                code: 'function f() { return 1; } var globalThis = {};',
            },
            {
                description: 'an imported globalThis',
                code: 'import globalThis from "./global"; export function f() { return 1; }',
            },
            {
                description: 'a class named globalThis',
                code: 'class globalThis { m() { return 1; } }',
            },
        ];

        test.each(globalThisBindingCases)(
            'should skip functions that see $description',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(0);
                expect(result.skippedUnsupportedCount).toBe(1);
                expect(result.code).toBe(code);
            },
        );

        it('should instrument functions that a globalThis binding does not reach', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(globalThis) { return 1; } function g() { { const globalThis = {}; } return 2; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;g'));
        });

        it('should return original code when nothing instrumented', () => {
            const code = 'function* gen() { yield 1; }';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });
    });

    describe('try-catch wrapping', () => {
        it('should wrap function body in try-catch', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.code).toContain('try {');
            expect(result.code).toContain('catch($dd_e)');
            expect(result.code).toContain('throw $dd_e;');
        });
    });

    describe('missing runtime', () => {
        const code = 'function add(a, b) { return a + b; }\nresult = add(1, 2);';

        it('should run where $dd_probes is not defined', () => {
            const result = transformCode({ ...BASE_OPTIONS, code });
            // A fresh global scope without the chunk bootstrap, like an iframe or a worker.
            const context: { result?: number } = {};

            expect(result.instrumentedCount).toBe(1);
            runInNewContext(result.code, context);
            expect(context.result).toBe(3);
        });

        it('should call $dd_probes when it is defined', () => {
            const result = transformCode({ ...BASE_OPTIONS, code });
            const functionIds: string[] = [];
            const context = {
                result: undefined,
                $dd_probes: (functionId: string) => {
                    functionIds.push(functionId);
                },
            };

            runInNewContext(result.code, context);
            expect(context.result).toBe(3);
            expect(functionIds).toEqual([hashFunctionId('src/utils.ts;add')]);
        });

        it('should not add string literals other than the function ID', () => {
            // RUM privacy would move any other string into the module's dictionary.
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(collectStringLiterals(result.code)).toEqual([
                hashFunctionId('src/utils.ts;add'),
            ]);
        });
    });

    describe('directive preservation', () => {
        it('should insert preamble after "use strict" directive', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { "use strict"; return 1; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toMatch(/"use strict";\s*\nlet \$dd_p0/);
        });

        it('should preserve multiple directives', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: `function f() { "use strict"; "use asm"; return 1; }`,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toMatch(/"use asm";\s*\nlet \$dd_p0/);
        });

        it('should not affect functions without directives', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toMatch(/\{\s*let \$dd_p0/);
        });
    });

    describe('local variable capture', () => {
        it('should inline args and local captures', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { const c = 1; return a + b + c; }',
            });

            expect(result.code).toContain('$dd_entry($dd_p0, this, {a, b})');
            expect(result.code).toContain('$dd_return($dd_p0, $dd_rv0, {c})');
        });

        it('should omit local captures when there are no locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { return a + b; }',
            });

            expect(result.code).toContain('$dd_entry($dd_p0, this, {a, b})');
            expect(result.code).toContain('$dd_return($dd_p0, $dd_rv0)');
        });

        it('should pass the args again, after the locals, when a parameter is reassigned', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { const c = 1; a += c; return a + b; }',
            });

            expect(result.code).toContain('$dd_return($dd_p0, $dd_rv0, {c}, {a, b})');
            expect(result.code).toContain('$dd_throw($dd_p0, $dd_e, {a, b})');
        });

        const typeScriptTargetCases = [
            { description: 'a non-null assertion', code: 'a! = 2;', expected: true },
            { description: 'a type assertion', code: '(a as number) = 2;', expected: true },
            {
                description: 'an angle-bracket type assertion',
                code: '(<number>a) = 2;',
                expected: true,
            },
            {
                description: 'a satisfies expression',
                code: '(a satisfies number) = 2;',
                expected: true,
            },
            { description: 'an update', code: 'a!++;', expected: true },
            { description: 'an array pattern', code: '[a!] = [2];', expected: true },
            { description: 'an object pattern', code: '({ x: a! } = { x: 2 });', expected: true },
            {
                description: 'a default value in a pattern',
                code: '[(a as number) = 2] = [];',
                expected: true,
            },
            { description: 'a rest element', code: '[...(a as any)] = [2];', expected: true },
            { description: 'a for-of loop', code: 'for ((a as any) of [2]) {}', expected: true },
            {
                description: 'only a read',
                code: 'use(a!, a as number, { x: a! });',
                expected: false,
            },
        ];

        test.each(typeScriptTargetCases)(
            'should detect reassignments through $description',
            ({ code, expected }) => {
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code: `function f(a?: any) { ${code} return a; }`,
                });

                expect(result.code.includes('$dd_return($dd_p0, $dd_rv0, void 0, {a})')).toBe(
                    expected,
                );
            },
        );

        it('should omit both helpers when there are no params and no locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.code).not.toMatch(/\$dd_e\d+/);
        });
    });

    describe('control flow', () => {
        it('should wrap returns in if/else branches', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(x) { if (x > 0) { return 1; } else { return -1; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_rv\d+ =/g);
            expect(returnMatches?.length).toBe(2);
        });

        it('should wrap returns in switch cases', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(x) { switch(x) { case 1: return "one"; case 2: return "two"; default: return "other"; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_rv\d+ =/g);
            expect(returnMatches?.length).toBe(3);
        });

        it('should wrap returns in try/catch/finally', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { try { return 1; } catch(e) { return 2; } finally { /* cleanup */ } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_rv\d+ =/g);
            expect(returnMatches?.length).toBe(2);
        });

        it('should wrap returns inside with statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(obj) { with (obj) { return x; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_rv\d+ =/g);
            expect(returnMatches?.length).toBe(1);
        });

        // Each `run` exits early when `skip` is true, so `f` logs `ran` only for the
        // second call. An unconditional return would leave the log empty.
        const braceLessReturnCases = [
            {
                description: 'an if statement',
                body: "if (skip) return; log.push('ran');",
            },
            {
                description: 'an else branch',
                body: "if (!skip) log.push('ran'); else return; log.push('after');",
                expected: 'ran,after',
            },
            {
                description: 'a nested if statement',
                body: "if (log) if (skip) return; log.push('ran');",
            },
            {
                description: 'a while loop',
                body: "while (skip) return; log.push('ran');",
            },
            {
                description: 'a for loop',
                body: "for (; skip; ) return; log.push('ran');",
            },
            {
                description: 'an if statement without a semicolon before the closing brace',
                body: "log.push(skip ? 'skip' : 'ran'); if (skip) return",
                expected: 'skip,ran',
            },
        ];

        test.each(braceLessReturnCases)(
            'should keep a bare return conditional in $description',
            ({ body, expected = 'ran' }) => {
                const code = [
                    'function f() {',
                    '  const log = [];',
                    '  run(true);',
                    '  run(false);',
                    "  return log.join(',');",
                    `  function run(skip) {${body}}`,
                    '}',
                ].join('\n');
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(2);
                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(runTransformedFunction(code)).toBe(expected);
                expect(runTransformedFunction(result.code)).toBe(expected);
            },
        );
    });

    describe('source maps', () => {
        it('should generate a source map when code is instrumented', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(result.map).toBeDefined();
            expect(result.map?.sources).toContain('/src/utils.ts');
        });

        it('should map the injected entry call back to the original function line', () => {
            // Even though the preamble lands on its own generated lines (not on
            // the function declaration line) the source map must resolve every
            // injected line back to the function it wraps. Magic-string
            // populates each injected line with a segment via `s.update()`;
            // before that, purely-injected lines had no segments at all and
            // resolved to `null`.
            const code = [
                "import { isDefined } from '@lib/type-guards';",
                '',
                'function getDebuggerServicesStatus(isLoadingCritical) {',
                "    return isLoadingCritical ? 'loading' : 'completed';",
                '}',
            ].join('\n');
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.map).toBeDefined();
            const lines = result.code.split('\n');
            const entryLineIndex = lines.findIndex((line) => line.includes('$dd_entry($dd_p0'));
            expect(entryLineIndex).toBeGreaterThan(-1);

            const traceMap = new TraceMap(JSON.parse(result.map!.toString()));
            const entryColumn = lines[entryLineIndex].indexOf('$dd_entry');
            const original = originalPositionFor(traceMap, {
                line: entryLineIndex + 1,
                column: entryColumn,
            });

            // Original function declaration is on line 3 (1-indexed) of the
            // source. Mapping any column on the entry-call line back through
            // the source map must land on that line, regardless of the column.
            expect(original.line).toBe(3);
        });
    });

    describe('functionTypes filtering', () => {
        const mixedCode = [
            'function decl() { return 1; }',
            'const expr = function() { return 2; };',
            'const arrow = () => 3;',
            'const obj = { method() { return 4; } };',
            'class Foo { classMethod() { return 5; } }',
        ].join('\n');

        it('should instrument all function types when functionTypes is undefined', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
            });

            expect(result.instrumentedCount).toBe(5);
            expect(result.totalFunctions).toBe(5);
        });

        it('should instrument only function declarations', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['functionDeclaration'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;decl'));
        });

        it('should instrument only arrow functions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['arrowFunction'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;arrow'));
        });

        it('should instrument only function expressions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['functionExpression'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;expr'));
        });

        it('should instrument only object methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['objectMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;method'));
        });

        it('should instrument only class methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['classMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;Foo.classMethod'));
        });

        it('should instrument only class private methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { #secret() { return 42; } pub() { return 1; } }',
                functionTypes: ['classPrivateMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;Foo.#secret'));
        });

        it('should instrument multiple selected types', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['arrowFunction', 'classMethod', 'functionDeclaration'],
            });

            expect(result.instrumentedCount).toBe(3);
            expect(result.code).toContain(probeCall('src/utils.ts;decl'));
            expect(result.code).toContain(probeCall('src/utils.ts;arrow'));
            expect(result.code).toContain(probeCall('src/utils.ts;Foo.classMethod'));
        });

        it('should return original code when no functions match the filter', () => {
            const code = 'const arrow = () => 1;';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                functionTypes: ['classMethod'],
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });
    });

    describe('namedOnly filtering', () => {
        it('should skip anonymous functions when namedOnly is true', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: '[1, 2].map((x) => x * 2);',
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(0);
        });

        it('should instrument named functions when namedOnly is true', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(1);
        });

        it('should instrument all functions when namedOnly is false', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: '[1, 2].map((x) => x * 2); const fn = () => 1;',
                namedOnly: false,
            });

            expect(result.instrumentedCount).toBe(2);
        });

        it('should combine namedOnly with functionTypes', () => {
            const code = [
                'const named = () => 1;',
                '[].map(() => 2);',
                'function decl() { return 3; }',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                functionTypes: ['arrowFunction'],
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;named'));
        });
    });

    describe('skip comments', () => {
        const SKIP_OPTIONS = { ...BASE_OPTIONS, honorSkipComments: true };

        it('should skip a const arrow function with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nconst fn = () => 1;',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.code).not.toContain('$dd_probes');
        });

        it('should skip an exported const arrow function with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nexport const fn = () => 1;',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should skip a named function declaration with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nfunction greet() { return "hi"; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should only skip the annotated declaration, not its successor', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: [
                    '// @dd-no-instrumentation',
                    'const fn1 = () => 1;',
                    'const fn2 = () => 2;',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;fn2'));
            expect(result.code).not.toContain(probeCall('src/utils.ts;fn1'));
        });

        it('should not skip an inner function when the outer function is annotated', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: [
                    '// @dd-no-instrumentation',
                    'function outer() {',
                    '  const inner = () => 1;',
                    '  return inner();',
                    '}',
                ].join('\n'),
            });

            // outer is skipped, but inner should still be instrumented
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;outer/inner'));
        });

        it('should skip all declarators in a multi-declarator const with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nconst a = () => 1, b = () => 2;',
            });

            // Both arrows share the same VariableDeclaration, so both are skipped
            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(2);
        });

        it('should skip an exported function declaration with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nexport function greet() { return "hi"; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should not skip a function when the comment is on an unrelated prior statement', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: ['// @dd-no-instrumentation', 'const x = 42;', 'const fn = () => 1;'].join(
                    '\n',
                ),
            });

            // The comment attaches to the `const x = 42` declaration, not to fn
            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;fn'));
        });
    });

    describe('quoted method names', () => {
        it('should instrument an object with a string-keyed method', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: "const obj = { 'my-method'() { return 1; } };",
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;my-method'));
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });

        it('should instrument an object with a numeric-keyed method', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const obj = { 42() { return 1; } };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall('src/utils.ts;42'));
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });

        it('should keep a method name containing a single quote out of the literal', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: `const obj = { "it's"() { return 1; } };`,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeCall("src/utils.ts;it's"));
            expect(Object.values(result.readableIds)).toEqual(["src/utils.ts;it's"]);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });
    });

    describe('function IDs', () => {
        const PROBE_ID_RX = /\$dd_probes\('([^']*)'\)/g;
        // The readable IDs of the functions that the code's probe calls pass the hash of.
        const getProbeIds = (result: TransformResult) => {
            const matches = result.code.matchAll(PROBE_ID_RX);
            return [...matches].map(([, functionId]) => result.readableIds[functionId]);
        };

        // The generator isn't instrumented, but its name is taken all the same.
        const code = [
            '[1].map(() => 1);',
            '// @dd-no-instrumentation',
            '[2].map(() => 2);',
            '[3].map(function () { return 3; });',
            '{ function* f() {} }',
            '{ function f() { return 4; } }',
        ].join('\n');

        const cases: {
            description: string;
            options: Partial<TransformOptions>;
            expected: string[];
        }[] = [
            {
                description: 'number functions with the same name in source order',
                options: {},
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#1',
                    'src/utils.ts;<anonymous>#2',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of other functions when a skip comment skips one',
                options: { honorSkipComments: true },
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#2',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of other functions when functionTypes skips one',
                options: { functionTypes: ['arrowFunction', 'functionDeclaration'] },
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#1',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of named functions when namedOnly skips anonymous ones',
                options: { namedOnly: true },
                expected: ['src/utils.ts;f#1'],
            },
        ];

        test.each(cases)('should $description', ({ options, expected }) => {
            const result = transformCode({ ...BASE_OPTIONS, ...options, code });

            expect(getProbeIds(result)).toEqual(expected);
            expect(Object.values(result.readableIds).sort()).toEqual([...expected].sort());
        });

        it('should give the path relative to the repository root, without the query string', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function total() { return 1; }',
                filePath: '/repo/app/src/Cart.vue?vue&type=script&lang.ts',
                repositoryRoot: '/repo',
            });

            expect(getProbeIds(result)).toEqual(['app/src/Cart.vue;total']);
        });

        const hashCases = [
            { description: 'a short ID', readableId: 'a.js;f' },
            { description: 'an ID with quotes', readableId: `src/a.js;"it's"` },
            { description: 'an ID with a backslash', readableId: 'src/a.js;a\\b' },
            { description: 'an ID with line breaks', readableId: 'src/a.js;a\nb\r\u2028\u2029' },
            { description: 'a long ID', readableId: `src/${'deep/'.repeat(50)}a.js;Cart.total` },
        ];

        test.each(hashCases)(
            'should hash $description into 12 characters that need no escaping',
            ({ readableId }) => {
                const functionId = hashFunctionId(readableId);

                expect(functionId).toMatch(/^[\w-]{12}$/);
                expect(hashFunctionId(readableId)).toBe(functionId);
            },
        );

        it('should hash the readable ID with SHA-256', () => {
            // The first 12 characters of the base64url SHA-256 of `a.js;f`. Changing how IDs are
            // hashed would change the ID of every function.
            expect(hashFunctionId('a.js;f')).toBe('5Pu6jBG8WD7X');
        });

        it('should give names that differ only in a lone surrogate different IDs', () => {
            // UTF-8 encodes every lone surrogate as U+FFFD.
            const result = transformCode({
                ...BASE_OPTIONS,
                code: "const obj = { '\\uD800'() { return 1; }, '\\uD801'() { return 2; }, '\\uFFFD'() { return 3; } };",
            });
            const readableIds = Object.values(result.readableIds).sort();
            const expected = ['src/utils.ts;\uD800', 'src/utils.ts;\uD801', 'src/utils.ts;�'];

            expect(readableIds).toEqual(expected.sort());
        });

        it('should not hash an ID as UTF-16 to the hash of another one as UTF-8', () => {
            // Both are the bytes 00 D8 80 00.
            const utf16Id = hashFunctionId('\uD800\u0080');
            const utf8Id = hashFunctionId('\u0000؀\u0000');

            expect(utf16Id).not.toBe(utf8Id);
        });

        it('should give functions with different readable IDs different function IDs', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function a() {} function b() {} const c = () => {}; [1].map(() => 1);',
            });
            const functionIds = Object.keys(result.readableIds);

            expect(functionIds).toHaveLength(4);
            expect(new Set(functionIds).size).toBe(4);
        });
    });

    describe('deterministic output', () => {
        it('should produce identical output across repeated transforms in the same process', () => {
            const options = {
                ...BASE_OPTIONS,
                code: [
                    'function add(a, b) { return a + b; }',
                    'const mul = (x, y) => x * y;',
                    'class Calc { sum(a, b) { return a + b; } }',
                ].join('\n'),
            };

            const result1 = transformCode(options);
            const result2 = transformCode(options);
            const result3 = transformCode(options);

            expect(result1.code).toBe(result2.code);
            expect(result2.code).toBe(result3.code);
            expect(result1.instrumentedCount).toBe(result2.instrumentedCount);
            expect(result2.instrumentedCount).toBe(result3.instrumentedCount);
        });
    });

    describe('full output (smoke tests)', () => {
        function normalizeCode(...lines: string[]): string {
            return lines.map((s) => s.trimStart()).join('\n');
        }

        it('should produce the expected output for a function with no arguments', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function getTime() { return Date.now(); }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function getTime() {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;getTime')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this); return ($dd_rv0 = Date.now(), $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with no arguments but with locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function getTime() { const now = Date.now(); return now; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function getTime() {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;getTime')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this); const now = Date.now(); return ($dd_rv0 = now, $dd_p0 ? $dd_return($dd_p0, $dd_rv0, {now}) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with a single return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function add(a, b) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;add')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {a, b}); return ($dd_rv0 = a + b, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should call the Exception Replay hook from the catch block when exceptionReplay is enabled', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                exceptionReplay: true,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function add(a, b) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;add')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {a, b}); return ($dd_rv0 = a + b, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); ',
                    `  } catch($dd_e) { if (globalThis.$dd_catch) $dd_catch('${hashFunctionId('src/utils.ts;add')}', $dd_e, this, {a, b}, $dd_p0); throw $dd_e; }`,
                    '}',
                ),
            );
        });

        it('should call the Exception Replay hook without arguments for a function without parameters', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                exceptionReplay: true,
                code: 'function getTime() { return Date.now(); }',
            });

            expect(result.code).toContain(
                `catch($dd_e) { if (globalThis.$dd_catch) $dd_catch('${hashFunctionId('src/utils.ts;getTime')}', $dd_e, this, void 0, $dd_p0); throw $dd_e; }`,
            );
        });

        it('should produce the expected output for a function with local variables', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { const sum = a + b; return sum; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function add(a, b) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;add')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {a, b}); const sum = a + b; return ($dd_rv0 = sum, $dd_p0 ? $dd_return($dd_p0, $dd_rv0, {sum}) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for returns before local declarations', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(flag) { if (flag) { return 1; } const later = 2; return later; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function f(flag) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;f')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {flag}); if (flag) { return ($dd_rv0 = 1, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); } const later = 2; return ($dd_rv0 = later, $dd_p0 ? $dd_return($dd_p0, $dd_rv0, {later}) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for returns before shadowing locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { let a = 1; if (a) { return; let a = 2; return a; } }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function f() {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;f')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this); let a = 1; if (a) { if ($dd_p0) $dd_return($dd_p0); return; let a = 2; return ($dd_rv0 = a, $dd_p0 ? $dd_return($dd_p0, $dd_rv0, {a}) : $dd_rv0); } ',
                    '    if ($dd_p0) $dd_return($dd_p0, void 0, {a});',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for an arrow function with expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'const double = (x) => {',
                    `  let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;double')};`,
                    '  try {',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x});',
                    '    const $dd_rv0 = x * 2;',
                    '    if ($dd_p0) $dd_return($dd_p0, $dd_rv0);',
                    '    return $dd_rv0;',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '};',
                ),
            );
        });

        it('should produce the expected output for an arrow function with parenthesized expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const getObj = (x) => ({key: x});',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'const getObj = (x) => {',
                    `  let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;getObj')};`,
                    '  try {',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x});',
                    '    const $dd_rv0 = {key: x};',
                    '    if ($dd_p0) $dd_return($dd_p0, $dd_rv0);',
                    '    return $dd_rv0;',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '};',
                ),
            );
        });

        it('should produce the expected output for an arrow in a derived constructor super call', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    super(items.map((x) => x * 2));',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {let $dd_t;',
                    '    ($dd_t = super(items.map((x) => {',
                    `      let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;B.constructor/<anonymous>')};`,
                    '      try {',
                    '        if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, $dd_t, {x});',
                    '        const $dd_rv0 = x * 2;',
                    '        if ($dd_p0) $dd_return($dd_p0, $dd_rv0, void 0, void 0, $dd_t);',
                    '        return $dd_rv0;',
                    '      } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e, void 0, $dd_t); throw $dd_e; }',
                    '    })));',
                    '  }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for an arrow body super call in a derived constructor', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {',
                    '    const init = () => super(args);',
                    '    init();',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {let $dd_t;',
                    '    const init = () => {',
                    `      let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;B.constructor/init')};`,
                    '      try {',
                    '        if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, $dd_t);',
                    '        const $dd_rv0 = ($dd_t = super(args));',
                    '        if ($dd_p0) $dd_return($dd_p0, $dd_rv0, void 0, void 0, $dd_t);',
                    '        return $dd_rv0;',
                    '      } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e, void 0, $dd_t); throw $dd_e; }',
                    '    };',
                    '    init();',
                    '  }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with no return statement', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function log(msg) { console.log(msg); }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function log(msg) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;log')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {msg}); console.log(msg); ',
                    '    if ($dd_p0) $dd_return($dd_p0);',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with multiple returns', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function abs(x) { if (x < 0) { return -x; } return x; }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function abs(x) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;abs')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x}); if (x < 0) { return ($dd_rv0 = -x, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); } return ($dd_rv0 = x, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0); ',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with a bare return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function earlyExit(x) { if (!x) { return; } console.log(x); }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function earlyExit(x) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;earlyExit')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x}); if (!x) { if ($dd_p0) $dd_return($dd_p0); return; } console.log(x); ',
                    '    if ($dd_p0) $dd_return($dd_p0);',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a brace-less bare return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function earlyExit(x) { if (!x) return; console.log(x); }',
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function earlyExit(x) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;earlyExit')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x}); if (!x) { if ($dd_p0) $dd_return($dd_p0); return; } console.log(x); ',
                    '    if ($dd_p0) $dd_return($dd_p0);',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });

        it('should omit the trailing return for a function with exhaustive if/else returns', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'function sign(x) {',
                    '  if (x > 0) {',
                    '    return 1;',
                    '  } else {',
                    '    return -1;',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function sign(x) {let $dd_p0 = globalThis.$dd_probes && ${probeCall('src/utils.ts;sign')};`,
                    '  try {',
                    '    let $dd_rv0;',
                    '    if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {x});',
                    '    if (x > 0) {',
                    '      return ($dd_rv0 = 1, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0);',
                    '    } else {',
                    '      return ($dd_rv0 = -1, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0);',
                    '    }',
                    '',
                    '  } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }',
                    '}',
                ),
            );
        });
    });
});

interface RuntimeGlobal {
    result: unknown;
}

interface RuntimeSandbox {
    $dd_probes: () => undefined;
    globalThis: RuntimeGlobal;
}

// TODO: Investigate if we can use this in more tests.
function runTransformedFunction(code: string): unknown {
    const runtimeGlobal: RuntimeGlobal = { result: undefined };
    const sandbox: RuntimeSandbox = {
        $dd_probes: () => undefined,
        globalThis: runtimeGlobal,
    };
    const executableCode = `${code}\nglobalThis.result = f();`;
    // A transform regression can turn a loop into an infinite one; fail instead of hanging.
    runInNewContext(executableCode, sandbox, { timeout: 1_000 });
    return runtimeGlobal.result;
}

function collectStringLiterals(code: string): string[] {
    const literals: string[] = [];
    const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') {
            return;
        }
        const { type, value } = node as { type?: unknown; value?: unknown };
        if (type === 'StringLiteral' && typeof value === 'string') {
            literals.push(value);
        }
        Object.values(node).forEach(visit);
    };
    visit(parse(code, { sourceType: 'unambiguous' }).program);
    return literals;
}

function validateSyntax(code: string, filePath: string): string | null {
    try {
        parse(code, {
            sourceType: 'unambiguous',
            plugins: ['jsx', 'typescript'],
            sourceFilename: filePath,
        });
        return null;
    } catch (e: unknown) {
        return e instanceof Error ? e.message : String(e);
    }
}

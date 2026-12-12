// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    annotateCalls,
    countAnnotatedCalls,
    getEsbuildTransformOptions,
    getIntroducedEsbuildMessages,
    getIntroducedUnreachableCode,
} from '@dd/tests/_jest/helpers/transformInvariants';

describe('Transform invariants', () => {
    const unreachableCases = [
        {
            description: 'accept unchanged code',
            input: 'function f(x) { if (!x) return; work(); }',
            output: 'function f(x) { if (!x) return; work(); }',
            expected: [],
        },
        {
            description: 'report code after a return moved out of its if',
            input: 'function f(x) { if (!x) return; work(); }',
            output: 'function f(x) { if (!x) report(); return; work(); }',
            expected: ['work(); }'],
        },
        {
            description: 'ignore the trailing return report after an exit',
            input: 'function f(x) { switch (x) { default: return 1; } }',
            output: 'function f(x) { switch (x) { default: return 1; } if ($dd_p0) $dd_return($dd_p0, undefined, this); }',
            expected: [],
        },
        {
            description: 'ignore code that was already unreachable',
            input: 'function f() { return; work(); }',
            output: 'function f() { report(); return; work(); }',
            expected: [],
        },
    ];

    test.each(unreachableCases)('should $description', ({ input, output, expected }) => {
        expect(getIntroducedUnreachableCode(input, output)).toEqual(expected);
    });

    test('should fail on output that does not parse', () => {
        expect(() => getIntroducedUnreachableCode('f();', 'f(;')).toThrow('Cannot analyze code');
    });

    const annotationCases = [
        {
            description: 'count an annotation directly in front of a call',
            code: 'const a = /* @__PURE__ */ make();',
            expected: 1,
        },
        {
            description: 'count the #__PURE__ syntax on a new expression',
            code: 'const a = /*#__PURE__*/ new Make();',
            expected: 1,
        },
        {
            description: 'count an annotation in front of the parens around a call',
            code: 'const a = /* @__PURE__ */ ((make()));',
            expected: 1,
        },
        {
            description: 'ignore an annotation in front of other parenthesized code',
            code: 'const a = /* @__PURE__ */ (b = make(), b);',
            expected: 0,
        },
        {
            description: 'ignore other comments',
            code: 'const a = /* note */ make();',
            expected: 0,
        },
    ];

    test.each(annotationCases)('should $description', ({ code, expected }) => {
        expect(countAnnotatedCalls(code)).toBe(expected);
    });

    test('should annotate every call and new expression', () => {
        const annotated = annotateCalls('const a = make(new Make(), other()); a.run();');

        expect(annotated).toBe(
            'const a = /* @__PURE__ */ make(/* @__PURE__ */ new Make(), /* @__PURE__ */ other()); /* @__PURE__ */ a.run();',
        );
        expect(countAnnotatedCalls(annotated)).toBe(4);
    });

    test('should also annotate the parens around a call', () => {
        const annotated = annotateCalls('const a = ((make()));');

        expect(annotated).toBe('const a = /* @__PURE__ */ ((/* @__PURE__ */ make()));');
        expect(countAnnotatedCalls(annotated)).toBe(2);
    });

    const loaderCases = [
        { filePath: '/src/a.js', expected: 'js' },
        { filePath: '/src/a.cjs', expected: 'js' },
        { filePath: '/src/a.jsx', expected: 'jsx' },
        { filePath: '/src/a.mts', expected: 'ts' },
        { filePath: '/src/A.TSX', expected: 'tsx' },
        { filePath: '/src/a.ts?raw', expected: 'ts' },
        { filePath: '/src/Cart.vue?vue&type=script&lang.ts', expected: 'js' },
    ];

    test.each(loaderCases)(
        'should build $filePath with the $expected loader',
        ({ filePath, expected }) => {
            const options = getEsbuildTransformOptions({ filePath, experimentalDecorators: true });

            expect(options.loader).toBe(expected);
        },
    );

    const esbuildCases = [
        {
            description: 'accept unchanged code',
            input: 'namespace N { export const f = () => 1; }',
            output: 'namespace N { export const f = () => 1; }',
            filePath: '/src/a.ts',
            expected: [],
        },
        {
            description: 'report this in a namespace, which Babel parses',
            input: 'namespace N { export const f = () => 1; }',
            output: 'namespace N { export const f = () => { use(this); return 1; }; }',
            filePath: '/src/a.ts',
            expected: [
                'Cannot use "this" here: (namespace N { export const f = () => { use(this); return 1; }; })',
            ],
        },
        {
            description: 'report a new warning',
            input: 'export const f = (x) => x;',
            output: 'export const f = (x) => x === -0;',
            filePath: '/src/a.js',
            expected: [
                'Comparison with -0 using the "===" operator will also match 0 (export const f = (x) => x === -0;)',
            ],
        },
        {
            description: 'ignore warnings esbuild already reported for the input',
            input: 'export const f = (x) => x === -0;',
            output: 'export const f = (x) => { report(); return x === -0; };',
            filePath: '/src/a.js',
            expected: [],
        },
        {
            description: 'read JSX in a TSX file',
            input: 'export const f = () => <b />;',
            output: 'export const f = () => { report(); return <b />; };',
            filePath: '/src/a.tsx',
            expected: [],
        },
    ];

    test.each(esbuildCases)('should $description', ({ input, output, filePath, expected }) => {
        const options = { filePath, experimentalDecorators: true };

        expect(getIntroducedEsbuildMessages(input, output, options)).toEqual(expected);
    });

    test('should fail on input that does not build', () => {
        const options = { filePath: '/src/a.ts', experimentalDecorators: true };

        expect(() => getIntroducedEsbuildMessages('f(;', 'f();', options)).toThrow(
            "esbuild can't build the input",
        );
    });
});

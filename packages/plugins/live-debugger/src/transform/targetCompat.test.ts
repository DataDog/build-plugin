// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { targetSupportsOptionalChaining } from './targetCompat';

describe('targetSupportsOptionalChaining', () => {
    const cases: Array<{
        description: string;
        target: string | string[] | false | undefined;
        expected: boolean;
    }> = [
        {
            description: 'default to true when target is undefined',
            target: undefined,
            expected: true,
        },
        {
            description: 'default to true when target is false (Vite no-transpile)',
            target: false,
            expected: true,
        },
        {
            description: 'default to true when target is an empty array',
            target: [],
            expected: true,
        },
        { description: 'support es2020 and newer', target: 'es2020', expected: true },
        {
            description: 'normalize whitespace and casing',
            target: [' ES2020 ', 'Chrome91'],
            expected: true,
        },
        { description: 'parse 3-part versions', target: 'safari13.1.0', expected: true },
        { description: 'support es2022', target: 'es2022', expected: true },
        { description: 'support esnext', target: 'esnext', expected: true },
        {
            description: 'support Vite baseline-widely-available preset',
            target: 'baseline-widely-available',
            expected: true,
        },
        {
            description:
                'reject Vite modules preset (includes chrome87/edge88 downleveled by esbuild)',
            target: 'modules',
            expected: false,
        },
        { description: 'reject es2019 and older', target: 'es2019', expected: false },
        { description: 'reject es2015', target: 'es2015', expected: false },
        { description: 'reject es6', target: 'es6', expected: false },
        { description: 'reject es5', target: 'es5', expected: false },
        { description: 'support chrome91 and newer', target: 'chrome91', expected: true },
        { description: 'reject chrome90', target: 'chrome90', expected: false },
        { description: 'support edge91 and newer', target: 'edge91', expected: true },
        { description: 'reject edge90', target: 'edge90', expected: false },
        { description: 'support opera77 and newer', target: 'opera77', expected: true },
        { description: 'reject opera76', target: 'opera76', expected: false },
        { description: 'support safari13.1', target: 'safari13.1', expected: true },
        { description: 'reject safari13', target: 'safari13', expected: false },
        { description: 'support ios13.4', target: 'ios13.4', expected: true },
        { description: 'reject ios13.3', target: 'ios13.3', expected: false },
        { description: 'support firefox74', target: 'firefox74', expected: true },
        { description: 'reject firefox73', target: 'firefox73', expected: false },
        { description: 'support node16.1', target: 'node16.1', expected: true },
        { description: 'reject node16.0', target: 'node16.0', expected: false },
        { description: 'support deno1.9', target: 'deno1.9', expected: true },
        { description: 'reject deno1.8', target: 'deno1.8', expected: false },
        { description: 'reject ie11', target: 'ie11', expected: false },
        {
            description: 'require every entry in a target list to support optional chaining',
            target: ['chrome91', 'safari13', 'firefox90'],
            expected: false,
        },
        {
            description: 'reject Vite 6 expanded modules target list',
            target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
            expected: false,
        },
        {
            description: 'support a target list where every entry meets the floor',
            target: ['chrome91', 'safari13.1', 'firefox74', 'edge91'],
            expected: true,
        },
        {
            description: 'reject unknown target names conservatively',
            target: ['web', 'browserslist'],
            expected: false,
        },
    ];

    test.each(cases)('should $description', ({ target, expected }) => {
        expect(targetSupportsOptionalChaining(target)).toBe(expected);
    });
});

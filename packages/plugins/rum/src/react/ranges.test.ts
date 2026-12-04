// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { transformSync } from 'esbuild';

import { CatalogueBuilder } from './catalogue';
import { getRangesFile } from './index';
import { buildRanges, getLineStarts, scanChunk } from './ranges';
import { transformModule } from './transform';

const IDS = new Set(['comp0001', 'comp0002', 'memo0001', 'hook0001', 'ctx00001', 'inner001']);

// Shaped like a minified chunk: renamed runtime alias, template literal IDs, comma expressions.
const MINIFIED = [
    'import e from"./runtime.js";',
    'function _(){let t=e.r(`comp0001`);try{return 1}catch(n){throw e.x(n,t),n}finally{e.o(t)}}',
    'e.s(_,`comp0001`);',
    'var u=class extends X{render(){return null}};e.s(u,"comp0002");',
    'var m=(0,f.memo)((0,f.forwardRef)(function(n){return n}));e.s(m,`memo0001`,2);',
    "function c(){return function(){}}e.s(c,'hook0001');",
    'var x=e.s((0,f.createContext)(1),`ctx00001`);',
    'function o(){function a(){return 1}return e.s(a,`inner001`),a}',
].join('\n');

const rangeOf = (code: string, snippet: string): [number, number] => {
    const start = code.indexOf(snippet);
    return [start, start + snippet.length];
};

describe('React chunk ranges', () => {
    test('a stamp points to the function or class it stamps', () => {
        const scan = scanChunk({ file: 'assets/index.js', code: MINIFIED }, IDS)!;
        expect(scan.file).toBe('assets/index.js');
        expect(scan.ranges).toEqual(
            [
                [
                    ...rangeOf(
                        MINIFIED,
                        'function _(){let t=e.r(`comp0001`);try{return 1}catch(n){throw e.x(n,t),n}finally{e.o(t)}}',
                    ),
                    'comp0001',
                ],
                [...rangeOf(MINIFIED, 'class extends X{render(){return null}}'), 'comp0002'],
                [...rangeOf(MINIFIED, 'function(n){return n}'), 'memo0001'],
                [...rangeOf(MINIFIED, 'function c(){return function(){}}'), 'hook0001'],
                [...rangeOf(MINIFIED, 'function a(){return 1}'), 'inner001'],
            ].sort((a, b) => (a[0] as number) - (b[0] as number)),
        );
        expect(scan.line_starts).toEqual(getLineStarts(MINIFIED));
    });

    test('chunks without stamps are left out', () => {
        expect(scanChunk({ file: 'assets/sdk.js', code: 'var a=`comp0001`;' }, IDS)).toBe(
            undefined,
        );
        expect(scanChunk({ file: 'assets/vendor.js', code: 'var a=1;' }, IDS)).toBe(undefined);
    });

    test('line starts follow the line terminators JavaScript counts', () => {
        expect(getLineStarts('a\nb\r\nc\rd\u2028e')).toEqual([0, 2, 5, 7, 9]);
    });

    test('ranges hold the transformed components and hooks after minification', () => {
        const source = `
            import { useEffect, useState } from 'react';
            import { jsx } from 'react/jsx-runtime';
            export function useCounter() {
                const [count, setCount] = useState(0);
                useEffect(() => setCount((value) => value + 1), []);
                return count;
            }
            export function Counter({ items }) {
                const count = useCounter();
                return jsx('ul', { onClick: () => count, children: items.map((item) => jsx('li', { children: item })) });
            }
        `;
        const transformed = transformModule({
            code: source,
            modulePath: 'src/Counter.jsx',
            absolutePath: '/repo/src/Counter.jsx',
            namespace: 'test',
        })!;
        const minified = transformSync(transformed.code, { minify: true, format: 'esm' }).code;
        const builder = new CatalogueBuilder();
        builder.set('/repo/src/Counter.jsx', transformed.entries);
        const catalogue = builder.build({
            service: 'app',
            version: '1',
            namespace: 'test',
            plugin: 'test',
        });

        const ranges = buildRanges(catalogue, [{ file: 'index.js', code: minified }]);
        expect(ranges).toMatchObject({ schema: 1, build_id: catalogue.build_id, service: 'app' });
        const [chunk] = ranges.chunks;
        const idOf = (name: string) =>
            [...catalogue.components, ...catalogue.hooks].find((entry) => entry.name === name)!.id;
        const byId = new Map(
            chunk.ranges.map(([start, end, id]) => [id, minified.slice(start, end)]),
        );
        expect([...byId.keys()].sort()).toEqual([idOf('Counter'), idOf('useCounter')].sort());
        // Each range is one function: its own prologue, none of the other's.
        expect(byId.get(idOf('Counter'))).toMatch(/^function \w+\(/);
        expect(byId.get(idOf('Counter'))).toContain(`.r(`);
        expect(byId.get(idOf('useCounter'))).toContain(`.h()`);
        expect(byId.get(idOf('useCounter'))).not.toContain(`.r(`);
    });

    test('the ranges file sits next to the catalogue', () => {
        expect(getRangesFile('/repo/.datadog/react-catalogue.json')).toBe(
            '/repo/.datadog/react-ranges.json',
        );
        expect(getRangesFile('/repo/dist/.catalogues/prod.json')).toBe(
            '/repo/dist/.catalogues/prod.ranges.json',
        );
    });
});

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { InjectPosition, type ChunkInfo } from '@dd/core/types';
import { getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import MagicString from 'magic-string';
import type { Plugin } from 'rollup';
import { rollup } from 'rollup';

import { getRollupPlugin } from './rollup';

const before = 'globalThis.before = true;';
const after = 'globalThis.after = true;';
const original = 'globalThis.originalValue = 42;';

test('Wraps the transformed chunk and preserves original source positions', async () => {
    const getBefore = jest.fn((_chunk: ChunkInfo) => before);
    const injection = getRollupPlugin(getMockLogger(), [
        { position: InjectPosition.BEFORE, value: getBefore },
        { position: InjectPosition.AFTER, value: after },
    ]);
    const bundle = await rollup({
        input: 'entry.js',
        plugins: [
            { name: 'input', resolveId: (id) => id, load: () => original },
            { name: 'injection', ...injection },
            {
                name: 'transform',
                renderChunk(code) {
                    const s = new MagicString(code);
                    s.prepend('/* transformed */\n');
                    return { code: s.toString(), map: s.generateMap({ hires: 'boundary' }) };
                },
            },
        ],
    });
    try {
        const {
            output: [chunk],
        } = await bundle.generate({
            format: 'iife',
            banner: '/* banner */',
            footer: '/* footer */',
            sourcemap: true,
        });

        const beforeOffset = chunk.code.indexOf(before);
        const afterOffset = chunk.code.indexOf(after);
        const [{ sourceOrHash }] = getBefore.mock.calls[0];
        expect(sourceOrHash).toContain('/* transformed */');
        expect(sourceOrHash).toContain('/* banner */');
        expect(sourceOrHash).toContain('(function');
        expect(sourceOrHash).toContain('/* footer */');
        expect(beforeOffset).toBeGreaterThanOrEqual(0);
        expect(afterOffset).toBeGreaterThan(beforeOffset);
        const betweenInjections = chunk.code.slice(beforeOffset + before.length, afterOffset);
        expect(betweenInjections).toContain(sourceOrHash.trimEnd());

        if (!chunk.map) {
            throw new Error('Expected a source map');
        }
        const rawMap = chunk.map.toString();
        const map = new TraceMap(rawMap);
        const lines = chunk.code.split('\n');
        const lineIndex = lines.findIndex((line) => line.includes('originalValue'));
        const position = originalPositionFor(map, {
            line: lineIndex + 1,
            column: lines[lineIndex].indexOf('originalValue'),
        });
        expect(position).toMatchObject({ source: 'entry.js', line: 1, column: 11 });
    } finally {
        await bundle.close();
    }
});

test('Returns the native object and reads it only after resolving a nonempty injection', async () => {
    const injection = getRollupPlugin(getMockLogger(), [
        {
            position: InjectPosition.BEFORE,
            value: ({ isEntry }) => (isEntry ? before : ''),
            injectIntoAllChunks: true,
        },
        { position: InjectPosition.AFTER, value: after },
    ]);
    const native = { prepend: jest.fn(), append: jest.fn() };
    const getNative = jest.fn((_fileName: string) => native);
    let entryResult: ReturnType<typeof injection.renderChunk.handler>;
    const hook: Plugin = {
        name: 'capture-native-result',
        renderChunk(code, chunk, options, meta) {
            const nativeMeta = {
                chunks: meta.chunks,
                get magicString() {
                    return getNative(chunk.fileName);
                },
            };
            const result = injection.renderChunk.handler(code, chunk, options, nativeMeta);
            if (chunk.isEntry) {
                // Rollup cannot consume Rolldown's native result.
                entryResult = result;
                return null;
            }
            return result;
        },
    };
    const bundle = await rollup({
        input: 'entry.js',
        plugins: [
            {
                name: 'input',
                resolveId: (id) => id,
                load: (id) => (id === 'entry.js' ? 'import("lazy.js");' : original),
            },
        ],
    });
    try {
        const baseline = await bundle.generate({ sourcemap: true });
        const actual = await bundle.generate({ sourcemap: true, plugins: [hook] });
        const [, lazyChunk] = actual.output;
        expect(lazyChunk).toBeDefined();
        expect(lazyChunk).toEqual(baseline.output[1]);

        expect(getNative.mock.calls).toEqual([['entry.js']]);
        if (!entryResult || typeof entryResult === 'string') {
            throw new Error('Expected a native renderChunk result');
        }
        expect(entryResult.code).toBe(native);
        expect(entryResult).not.toHaveProperty('map');
        expect(native.prepend).toHaveBeenCalledWith(expect.stringContaining(before));
        expect(native.append).toHaveBeenCalledWith(expect.stringContaining(after));
    } finally {
        await bundle.close();
    }
});

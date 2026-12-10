// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { InjectPosition } from '@dd/core/types';
import { getContentToInject } from '@dd/internal-injection-plugin/helpers';
import { getRollupPlugin } from '@dd/internal-injection-plugin/rollup';
import type { ContentsToInject } from '@dd/internal-injection-plugin/types';
import { mockLogger } from '@dd/tests/_jest/helpers/mocks';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import MagicString from 'magic-string';
import type { OutputChunk, Plugin } from 'rollup';
import { rollup } from 'rollup';

const OUTPUT_BANNER = '/* Output banner. */';
const CONTENTS: ContentsToInject = [
    { position: InjectPosition.BEFORE, value: 'console.log("before");' },
    { position: InjectPosition.AFTER, value: 'console.log("after");' },
];
const SOURCES: Record<string, string> = {
    'entry.js': [
        'const greet = (name) => {',
        "    const greeting = 'Hello ' + name;",
        '    console.log(greeting);',
        '};',
        '',
        "greet('entry');",
        "import('./lazy.js').then(({ lazy }) => greet(lazy()));",
    ].join('\n'),
    'lazy.js': "export const lazy = () => 'lazy';",
};
// Tokens of entry.js to look up in the sourcemaps, on lines 2, 3 and 6.
const TOKENS = ["greeting = 'Hello", 'console.log(greeting)', "greet('entry')"];

const virtualModules: Plugin = {
    name: 'virtual-modules',
    resolveId: (source) => source.replace(/^\.\//, ''),
    load: (id) => SOURCES[id],
};

// Put the chunk on a single line, like a minifier, with a high resolution sourcemap,
// so the following sourcemaps also need a high resolution to keep the columns.
const minifier: Plugin = {
    name: 'minifier',
    renderChunk(code) {
        const s = new MagicString(code);
        for (const match of code.matchAll(/\n\s*/g)) {
            s.overwrite(match.index, match.index + match[0].length, ' ');
        }
        return { code: s.toString(), map: s.generateMap({ hires: true }) };
    },
};

// Mimic Rolldown's "experimental.nativeMagicString", a MagicString getter in renderChunk's meta.
const withNativeMagicString = (plugin: Plugin, nativeMagicStrings: MagicString[]): Plugin => {
    const { renderChunk } = plugin;
    if (!renderChunk || typeof renderChunk === 'function') {
        throw new Error('Expected renderChunk to be an object hook.');
    }
    return {
        ...plugin,
        renderChunk: {
            ...renderChunk,
            handler(code, chunk, outputOptions, meta) {
                const nativeMeta = Object.defineProperty({ ...meta }, 'magicString', {
                    get() {
                        const magicString = Object.assign(new MagicString(code), {
                            isRolldownMagicString: true,
                        });
                        nativeMagicStrings.push(magicString);
                        return magicString;
                    },
                });
                return renderChunk.handler.call(this, code, chunk, outputOptions, nativeMeta);
            },
        },
    };
};

const build = async (sourcemap: boolean, injectionPlugin?: Plugin) => {
    // The minifier comes after the injection plugin, which should still run last.
    const plugins = injectionPlugin ? [virtualModules, injectionPlugin] : [virtualModules];
    plugins.push(minifier);
    const bundle = await rollup({ input: 'entry.js', plugins });
    const { output } = await bundle.generate({
        banner: OUTPUT_BANNER,
        chunkFileNames: '[name].js',
        // Hidden to keep the sourceMappingURL comment out of the code.
        sourcemap: sourcemap ? 'hidden' : false,
    });
    await bundle.close();

    const getChunk = (fileName: string) => {
        const chunk = output.find((file) => file.fileName === fileName);
        if (chunk?.type !== 'chunk') {
            throw new Error(`Could not find ${fileName} in the output.`);
        }
        return chunk;
    };
    return { entry: getChunk('entry.js'), lazy: getChunk('lazy.js') };
};

const getInjectionPlugin = (nativeMagicStrings?: MagicString[]) => {
    const plugin: Plugin = { name: 'injection', ...getRollupPlugin(mockLogger, CONTENTS) };
    return nativeMagicStrings ? withNativeMagicString(plugin, nativeMagicStrings) : plugin;
};

// The baseline code, wrapped with the injections.
const getInjectedCode = (baselineCode: string) => {
    const banner = getContentToInject(CONTENTS, InjectPosition.BEFORE);
    const footer = getContentToInject(CONTENTS, InjectPosition.AFTER);
    // Rollup adds a trailing new line after the renderChunk hooks.
    return `${banner}\n${baselineCode.replace(/\n$/, '')}\n${footer}\n`;
};

const getOriginalPositions = (chunk: OutputChunk) => {
    const traceMap = new TraceMap(String(chunk.map));
    return TOKENS.map((token) => {
        const lines = chunk.code.slice(0, chunk.code.indexOf(token)).split('\n');
        const position = { line: lines.length, column: lines[lines.length - 1].length };
        return originalPositionFor(traceMap, position);
    });
};

describe('Injection Plugin | Rollup', () => {
    test.each([
        { description: 'magic-string', native: false },
        { description: "Rolldown's native MagicString", native: true },
    ])('Should inject with accurate sourcemaps using $description', async ({ native }) => {
        const nativeMagicStrings: MagicString[] = [];
        const baseline = await build(true);
        const result = await build(
            true,
            getInjectionPlugin(native ? nativeMagicStrings : undefined),
        );

        // Around the entry, outside the output banner, after all the other renderChunk hooks.
        expect(result.entry.code).toBe(getInjectedCode(baseline.entry.code));
        // Chunks without injections are untouched.
        expect(result.lazy.code).toBe(baseline.lazy.code);
        expect(String(result.lazy.map)).toBe(String(baseline.lazy.map));

        // The original code is still mapped to the same positions.
        const baselinePositions = getOriginalPositions(baseline.entry);
        expect(baselinePositions.map(({ line }) => line)).toEqual([2, 3, 6]);
        expect(getOriginalPositions(result.entry)).toEqual(baselinePositions);

        // Rolldown's MagicString is read once, for the injected chunk, and used.
        const usedNativeMagicStrings = nativeMagicStrings.map((s) => s.hasChanged());
        expect(usedNativeMagicStrings).toEqual(native ? [true] : []);
    });

    test('Should not generate a sourcemap when the output has none', async () => {
        const nativeMagicStrings: MagicString[] = [];
        const baseline = await build(false);
        const result = await build(false, getInjectionPlugin(nativeMagicStrings));

        expect(result.entry.code).toBe(getInjectedCode(baseline.entry.code));
        expect(result.entry.map).toBeNull();
        expect(nativeMagicStrings).toEqual([]);
    });
});

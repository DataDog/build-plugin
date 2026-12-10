// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { hashFunctionId } from '../transform/functionId';

import { serializeSymbolTable } from './serialize';
import { buildSymbolTable } from './table';
import type { ChunkFunction, ChunkFunctions } from './types';

const DEBUG_ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEBUG_ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
// A function ID that no module kept a readable ID for.
const UNNAMED_FUNCTION_ID = 'unnamed00000';

// The readable ID of each function ID that the tests' modules kept.
const READABLE_IDS = new Map<string, string>();

const getFunction = (
    readableId: string | undefined,
    lines: [number, number] | undefined,
    parentIndex?: number,
): ChunkFunction => {
    let functionId = UNNAMED_FUNCTION_ID;
    if (readableId !== undefined) {
        functionId = hashFunctionId(readableId);
        READABLE_IDS.set(functionId, readableId);
    }

    return {
        functionId,
        parentIndex,
        start: lines ? { line: lines[0], column: 0 } : undefined,
        end: lines ? { line: lines[1], column: 0 } : undefined,
    };
};

const toReadableId = (functionId: string) => READABLE_IDS.get(functionId) ?? functionId;

// A function that a version of the plugin from before the hashes instrumented.
const getLegacyFunction = (readableId: string, lines: [number, number]): ChunkFunction => ({
    functionId: readableId,
    parentIndex: undefined,
    start: { line: lines[0], column: 0 },
    end: { line: lines[1], column: 0 },
});

const getChunk = (
    debugId: string | undefined,
    functions: ChunkFunction[],
    filepath = 'out.js',
): ChunkFunctions => ({ filepath, debugId, functions });

describe('buildSymbolTable', () => {
    const cases = [
        {
            description: 'list the same function once when several chunks contain it',
            chunks: [
                getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 3])]),
                getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;add', [1, 3])]),
            ],
            expected: { functionIds: ['app/src/a.js;add'] },
        },
        {
            // Modules of the same file with different queries can share IDs.
            description: 'keep functions that share an ID at different places',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction('app/src/a.js;render', [1, 3]),
                    getFunction('app/src/a.js;render', [5, 7]),
                ]),
            ],
            expected: { functionIds: ['app/src/a.js;render', 'app/src/a.js;render'] },
        },
        {
            description: 'leave out functions outside the repository and invalid IDs',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction('../shared/a.js;outside', [1, 3]),
                    getFunction('/elsewhere/a.js;absolute', [1, 3]),
                    getFunction('no-separator', [1, 3]),
                    getFunction('app/src/a.js;inside', [1, 3]),
                ]),
            ],
            expected: {
                functionIds: ['app/src/a.js;inside'],
                outsideModulePaths: ['../shared/a.js', '/elsewhere/a.js'],
                invalidReadableIds: ['no-separator'],
            },
        },
        {
            // For instance because a bundler cache dropped the module's readable IDs.
            description: 'leave out functions without a readable ID',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction(undefined, [1, 9]),
                    getFunction('app/src/a.js;inner', [2, 4], 0),
                ]),
                getChunk(DEBUG_ID_B, [getFunction(undefined, [1, 9])]),
            ],
            expected: {
                functionIds: ['app/src/a.js;inner'],
                unnamedFunctionIds: [UNNAMED_FUNCTION_ID],
            },
        },
        {
            // A cache can return modules that a version of the plugin from before the hashes built.
            description: 'name functions whose ID is still a readable ID',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getLegacyFunction('app/src/a.js;legacy', [1, 3]),
                    getFunction('app/src/a.js;hashed', [5, 7]),
                ]),
            ],
            expected: { functionIds: ['app/src/a.js;legacy', 'app/src/a.js;hashed'] },
        },
    ];

    test.each(cases)('Should $description.', ({ chunks, expected }) => {
        const result = buildSymbolTable(chunks, READABLE_IDS);
        const functionIds = result.table.entries.map((entry) => toReadableId(entry.functionId));
        const outsideModulePaths = [...result.outsideModulePaths];
        const unnamedFunctionIds = [...result.unnamedFunctionIds];
        const invalidReadableIds = [...result.invalidReadableIds];

        expect(functionIds).toEqual(expected.functionIds);
        expect(outsideModulePaths).toEqual(expected.outsideModulePaths ?? []);
        expect(unnamedFunctionIds).toEqual(expected.unnamedFunctionIds ?? []);
        expect(invalidReadableIds).toEqual(expected.invalidReadableIds ?? []);
    });

    test('Should give each entry the hashed function ID and the readable name.', () => {
        const chunks = [getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;Cart.total', [1, 3])])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(table.entries).toEqual([
            expect.objectContaining({
                functionId: hashFunctionId('app/src/a.js;Cart.total'),
                name: 'Cart.total',
                sourceFile: 'app/src/a.js',
            }),
        ]);
    });

    test('Should drop copies without a line range when another copy has one.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;outer', undefined),
                getFunction('app/src/a.js;inner', [2, 4], 0),
            ]),
            getChunk(DEBUG_ID_B, [
                getFunction('app/src/a.js;outer', [1, 9]),
                getFunction('app/src/a.js;unmapped', undefined),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const entries = table.entries.map(({ functionId, start, parentKey }) => ({
            functionId: toReadableId(functionId),
            located: Boolean(start),
            hasParent: Boolean(parentKey),
        }));

        expect(entries).toEqual([
            { functionId: 'app/src/a.js;inner', located: true, hasParent: false },
            { functionId: 'app/src/a.js;outer', located: true, hasParent: false },
            { functionId: 'app/src/a.js;unmapped', located: false, hasParent: false },
        ]);
    });

    test('Should record which chunks contain each file.', () => {
        const chunks = [
            getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;add', [1, 3])]),
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;add', [1, 3]),
                getFunction('app/src/b.js;sub', [1, 3]),
            ]),
            getChunk(DEBUG_ID_A, []),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const fileChunkDebugIds = Object.fromEntries(table.fileChunkDebugIds ?? []);

        expect(table.chunkDebugIds).toEqual([DEBUG_ID_A, DEBUG_ID_B]);
        expect(fileChunkDebugIds).toEqual({
            'app/src/a.js': [DEBUG_ID_A, DEBUG_ID_B],
            'app/src/b.js': [DEBUG_ID_A],
        });
    });

    test('Should leave out chunk debug IDs when a chunk with functions has none.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 3])]),
            getChunk(undefined, [getFunction('app/src/b.js;sub', [1, 3])]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(table.chunkDebugIds).toBeUndefined();
        expect(table.fileChunkDebugIds).toBeUndefined();
    });

    test('Should only nest functions under enclosing functions of the same file.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;outer', [1, 9]),
                // Inlined into `outer` by a minifier.
                getFunction('app/src/b.js;inlined', [1, 3], 0),
                getFunction('app/src/a.js;inner', [2, 4], 1),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [outer, inlined, inner] = table.entries;

        expect(outer.parentKey).toBeUndefined();
        expect(inlined.parentKey).toBeUndefined();
        expect(inner.parentKey).toBe(outer.key);
    });
});

describe('serializeSymbolTable', () => {
    test('Should convert the table to SymDB scopes in source order.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/b.js;Cart.size:get', [10, 12]),
                getFunction('app/src/b.js;outer', [1, 8]),
                getFunction('app/src/b.js;outer/<anonymous>#1', [3, 5], 1),
                getFunction('app/src/a.js;unmapped', undefined),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(serializeSymbolTable(table, '1.0.0')).toEqual({
            language: 'browser',
            version: '1.0.0',
            chunk_debug_ids: [DEBUG_ID_A],
            scopes: [
                {
                    scope_type: 'MODULE',
                    name: 'app/src/a.js',
                    source_file: 'app/src/a.js',
                    language_specifics: { chunk_debug_ids: [DEBUG_ID_A] },
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'unmapped',
                            source_file: 'app/src/a.js',
                            language_specifics: {
                                function_id: hashFunctionId('app/src/a.js;unmapped'),
                            },
                        },
                    ],
                },
                {
                    scope_type: 'MODULE',
                    name: 'app/src/b.js',
                    source_file: 'app/src/b.js',
                    language_specifics: { chunk_debug_ids: [DEBUG_ID_A] },
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'outer',
                            source_file: 'app/src/b.js',
                            start_line: 1,
                            end_line: 8,
                            language_specifics: {
                                function_id: hashFunctionId('app/src/b.js;outer'),
                            },
                            scopes: [
                                {
                                    scope_type: 'FUNCTION',
                                    name: '<anonymous>',
                                    source_file: 'app/src/b.js',
                                    start_line: 3,
                                    end_line: 5,
                                    language_specifics: {
                                        function_id: hashFunctionId(
                                            'app/src/b.js;outer/<anonymous>#1',
                                        ),
                                    },
                                },
                            ],
                        },
                        {
                            scope_type: 'FUNCTION',
                            name: 'Cart.size:get',
                            source_file: 'app/src/b.js',
                            start_line: 10,
                            end_line: 12,
                            language_specifics: {
                                function_id: hashFunctionId('app/src/b.js;Cart.size:get'),
                            },
                        },
                    ],
                },
            ],
        });
    });

    test('Should leave out the version and chunk debug IDs when unknown.', () => {
        const chunks = [getChunk(undefined, [getFunction('app/src/a.js;add', [1, 3])])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const payload = serializeSymbolTable(table, undefined);

        expect(payload).not.toHaveProperty('version');
        expect(payload).not.toHaveProperty('chunk_debug_ids');
        expect(payload.scopes[0]).not.toHaveProperty('language_specifics');
    });
});

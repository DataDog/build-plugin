// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { InjectPosition, type ToInjectItem } from '@dd/core/types';
import {
    isInitialChunk,
    prepareInjections,
    processDistantFile,
    processLocalFile,
    resolveWithFallback,
} from '@dd/internal-injection-plugin/helpers';
import { addFixtureFiles, mockLogger } from '@dd/tests/_jest/helpers/mocks';
import nock from 'nock';
import path from 'path';

jest.mock('@dd/core/helpers/fs', () => {
    const original = jest.requireActual('@dd/core/helpers/fs');
    return {
        ...original,
        readFile: jest.fn(),
    };
});

const localFileContent = 'local file content';
const distantFileContent = 'distant file content';
const codeContent = 'code content';

const code: ToInjectItem = { type: 'code', value: codeContent, position: InjectPosition.BEFORE };
const existingFile: ToInjectItem = {
    type: 'file',
    value: 'fixtures/local-file.js',
    position: InjectPosition.BEFORE,
};
const nonExistingFile: ToInjectItem = {
    type: 'file',
    value: 'fixtures/non-existing-file.js',
    position: InjectPosition.BEFORE,
};
const existingDistantFile: ToInjectItem = {
    type: 'file',
    value: 'https://example.com/distant-file.js',
    position: InjectPosition.BEFORE,
};
const nonExistingDistantFile: ToInjectItem = {
    type: 'file',
    value: 'https://example.com/non-existing-distant-file.js',
    position: InjectPosition.BEFORE,
};

describe('Injection Plugin Helpers', () => {
    let nockScope: nock.Scope;

    beforeEach(async () => {
        nockScope = nock('https://example.com')
            .get('/distant-file.js')
            .reply(200, distantFileContent);

        // Add some fixtures.
        addFixtureFiles(
            {
                [existingFile.value as string]: localFileContent,
            },
            process.cwd(),
        );
    });

    describe('prepareInjections', () => {
        test('Should process injections without throwing.', async () => {
            const items: ToInjectItem[] = [
                code,
                existingFile,
                nonExistingFile,
                existingDistantFile,
                nonExistingDistantFile,
            ];

            const contentsToInject: ReturnType<typeof Array<any>> = [];
            await prepareInjections(mockLogger, items, contentsToInject);
            expect(contentsToInject).toEqual([
                { type: 'code', position: InjectPosition.BEFORE, value: codeContent },
                { type: 'file', position: InjectPosition.BEFORE, value: localFileContent },
                { type: 'file', position: InjectPosition.BEFORE, value: '' },
                { type: 'file', position: InjectPosition.BEFORE, value: distantFileContent },
                { type: 'file', position: InjectPosition.BEFORE, value: '' },
            ]);

            expect(nockScope.isDone()).toBe(true);
        });
    });

    describe('resolveWithFallback', () => {
        test.each<{ description: string; item: ToInjectItem; expectation?: string }>([
            {
                description: 'basic code',
                expectation: codeContent,
                item: code,
            },
            {
                description: 'an existing file',
                expectation: localFileContent,
                item: existingFile,
            },
            {
                description: 'a non existing file',
                item: nonExistingFile,
            },
            {
                description: 'an existing distant file',
                expectation: distantFileContent,
                item: existingDistantFile,
            },
            {
                description: 'a non existing distant file',
                item: nonExistingDistantFile,
            },
            {
                description: 'failing fallbacks',
                item: {
                    ...nonExistingDistantFile,
                    fallback: nonExistingFile,
                },
            },
            {
                description: 'successful fallbacks',
                expectation: codeContent,
                item: {
                    ...nonExistingDistantFile,
                    fallback: {
                        ...nonExistingFile,
                        fallback: code,
                    },
                },
            },
        ])('Should process $description without throwing.', async ({ item, expectation }) => {
            expect.assertions(1);
            return expect(resolveWithFallback(item, mockLogger)).resolves.toEqual(
                expectation ?? '',
            );
        });
    });

    describe('processLocalFile', () => {
        test.each([
            {
                description: 'with a relative path',
                value: './fixtures/local-file.js',
                expectation: localFileContent,
            },
            {
                description: 'with an absolute path',
                value: path.join(process.cwd(), './fixtures/local-file.js'),
                expectation: localFileContent,
            },
        ])('Should process local file $description.', async ({ value, expectation }) => {
            expect.assertions(1);
            return expect(processLocalFile(value)).resolves.toEqual(expectation);
        });
    });

    describe('processDistantFile', () => {
        test('Should timeout after a given delay.', async () => {
            nock('https://example.com')
                .get('/delayed-distant-file.js')
                .delay(10)
                .reply(200, 'delayed distant file content');

            await expect(
                processDistantFile('https://example.com/delayed-distant-file.js', 1),
            ).rejects.toThrow('Timeout');
        });
    });
});

// Outside the suite above, whose `beforeEach` sets up a request mock for every test.
describe('Injection Plugin Helpers: isInitialChunk', () => {
    const chunk = (fileName: string, isEntry: boolean, imports: string[] = []) => ({
        fileName,
        isEntry,
        imports,
    });
    const chunks = Object.fromEntries(
        [
            chunk('index.js', true, ['vendor.js']),
            chunk('vendor.js', false, ['runtime.js']),
            chunk('runtime.js', false),
            // Imported dynamically only: loads after the page.
            chunk('lazy.js', false, ['index.js', 'shared.js']),
            chunk('shared.js', false),
        ].map((node) => [node.fileName, node]),
    );

    test.each([
        ['index.js', true],
        ['vendor.js', true],
        ['runtime.js', true],
        ['lazy.js', false],
        ['shared.js', false],
    ])('should tell whether %s loads with the page', (fileName, expected) => {
        expect(isInitialChunk(chunks[fileName], chunks)).toBe(expected);
    });
});

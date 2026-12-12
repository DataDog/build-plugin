// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import os from 'os';
import path from 'path';

import { assertSourceMapsShowSources } from './source-maps';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-source-maps-${process.pid}`);
const SOURCE_PATTERN = /^webpack:\/\/app\/\.\/(src\/[^?]+)/;
const MAIN_FILE = 'src/main.ts';
const MAIN_CONTENT = 'export const main = (): number => 1;';
const MAIN_SOURCE = `webpack://app/./${MAIN_FILE}`;
const RUNTIME_SOURCE = 'webpack://app/webpack/bootstrap';

type SourceMapStub = {
    sources: string[];
    sourcesContent: (string | null)[];
};

// Writes the target's main file, and each output file with its source map, if
// any. Returns the output files' paths.
const writeBuild = async (output: Record<string, SourceMapStub | undefined>): Promise<string[]> => {
    await rm(TEST_ROOT);
    const mainPath = path.resolve(TEST_ROOT, MAIN_FILE);
    await outputFile(mainPath, MAIN_CONTENT);

    const filePaths: string[] = [];
    for (const [fileName, map] of Object.entries(output)) {
        const filePath = path.resolve(TEST_ROOT, 'dist', fileName);
        await outputFile(filePath, 'console.log(1);');
        if (map) {
            await outputJson(`${filePath}.map`, { version: 3, mappings: '', ...map });
        }
        filePaths.push(filePath);
    }
    return filePaths;
};

describe('Source map canary assertions', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    const acceptedCases = [
        {
            description: "accept maps that show the target's files as they are",
            output: {
                'main.js': {
                    sources: [MAIN_SOURCE, RUNTIME_SOURCE],
                    sourcesContent: [MAIN_CONTENT, 'runtime'],
                },
                'vendor.js': undefined,
            },
        },
        {
            description: 'ignore the hash webpack adds to modules that share a file',
            output: {
                'main.js': { sources: [`${MAIN_SOURCE}?4073`], sourcesContent: [MAIN_CONTENT] },
            },
        },
    ];

    test.each(acceptedCases)('should $description', async ({ output }) => {
        const filePaths = await writeBuild(output);

        const assertion = assertSourceMapsShowSources(filePaths, TEST_ROOT, SOURCE_PATTERN);

        await expect(assertion).resolves.toBeUndefined();
    });

    const rejectedCases = [
        {
            description: "reject a map that shows other content than the target's file",
            output: {
                'main.js': {
                    sources: [MAIN_SOURCE],
                    sourcesContent: ['var main = function () { return 1; };'],
                },
            },
            expected: `shows other content for ${MAIN_SOURCE} than`,
        },
        {
            description: 'reject a map without the content of a source',
            output: { 'main.js': { sources: [MAIN_SOURCE], sourcesContent: [null] } },
            expected: `has no content for ${MAIN_SOURCE}`,
        },
        {
            description: 'reject a build without source maps',
            output: { 'main.js': undefined },
            expected: 'No source map lists a source matching',
        },
        {
            description: "reject maps without any of the target's sources",
            output: { 'main.js': { sources: [RUNTIME_SOURCE], sourcesContent: ['runtime'] } },
            expected: 'No source map lists a source matching',
        },
    ];

    test.each(rejectedCases)('should $description', async ({ output, expected }) => {
        const filePaths = await writeBuild(output);

        const assertion = assertSourceMapsShowSources(filePaths, TEST_ROOT, SOURCE_PATTERN);

        await expect(assertion).rejects.toThrow(expected);
    });
});

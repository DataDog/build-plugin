// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { readFileSync } from '@dd/core/helpers/fs';
import {
    annotateCalls,
    countAnnotatedCalls,
    getIntroducedEsbuildMessages,
    getIntroducedUnreachableCode,
} from '@dd/tests/_jest/helpers/transformInvariants';
import { globSync } from 'glob';
import path from 'path';

import { transformCode } from './index';
import type { TransformOptions } from './index';

interface CorpusPackage {
    name: string;
    pattern: string;
}

// Published code of the plugin's own dependencies: real-world JavaScript with many
// guard clauses and call shapes, pinned by the lockfile. Unit tests cover the
// shapes we thought of; this covers the ones we did not.
const JAVASCRIPT_PACKAGES: CorpusPackage[] = [
    { name: '@babel/traverse', pattern: '**/*.{js,mjs,cjs}' },
    { name: 'magic-string', pattern: '**/*.{js,mjs,cjs}' },
    { name: '@jridgewell/trace-mapping', pattern: '**/*.{js,mjs,cjs}' },
    { name: 'picomatch', pattern: '**/*.{js,mjs,cjs}' },
];

// TypeScript that packages publish as their authors wrote it, which is what esbuild builds hand
// the transform: the Browser SDK, which the RUM plugin depends on, and the implementation of RxJS,
// which has angle-bracket type assertions and parameter properties throughout.
const TYPESCRIPT_PACKAGES: CorpusPackage[] = [
    { name: '@datadog/browser-core', pattern: 'src/**/*.ts' },
    { name: '@datadog/browser-rum-core', pattern: 'src/**/*.ts' },
    { name: '@datadog/browser-rum', pattern: 'src/**/*.ts' },
    { name: 'rxjs', pattern: 'src/internal/**/*.ts' },
];

const BASE_OPTIONS: Omit<TransformOptions, 'code' | 'filePath' | 'repositoryRoot'> = {
    honorSkipComments: true,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: false,
    hasUndefinedTopLevelThis: false,
};

const getCorpusFiles = (
    corpusPackages: CorpusPackage[],
): { description: string; filePath: string; packageName: string; packageRoot: string }[] => {
    return corpusPackages.flatMap(({ name, pattern }) => {
        const packageJsonPath = require.resolve(`${name}/package.json`);
        const packageRoot = path.dirname(packageJsonPath);
        const filePaths = globSync(pattern, {
            cwd: packageRoot,
            absolute: true,
            ignore: ['node_modules/**', '**/*.min.js', '**/*.d.ts'],
        });
        return filePaths.sort().map((filePath) => {
            const relativePath = path.relative(packageRoot, filePath);
            return {
                description: `${name}/${relativePath}`,
                filePath,
                packageName: name,
                packageRoot,
            };
        });
    });
};

// The decorators setting matches the transform's.
const getCompileOptions = (filePath: string) => ({ filePath, experimentalDecorators: true });

describe('transformCode on real-world code', () => {
    describe('JavaScript', () => {
        const corpusFiles = getCorpusFiles(JAVASCRIPT_PACKAGES);

        test('should find files in each package', () => {
            const foundPackages = corpusFiles.map(({ packageName }) => packageName);
            const expectedPackages = JAVASCRIPT_PACKAGES.map(({ name }) => name);
            const distinctFoundPackages = new Set(foundPackages);

            expect([...distinctFoundPackages]).toEqual(expectedPackages);
        });

        // The calls get PURE annotations first, so each file also checks that every
        // annotation stays in front of its call wherever the transform inserts code.
        test.each(corpusFiles)(
            'should keep the behavior of $description',
            ({ filePath, packageRoot }) => {
                const source = readFileSync(filePath);
                const code = annotateCalls(source);
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    filePath,
                    repositoryRoot: packageRoot,
                });
                const compileOptions = getCompileOptions(filePath);

                expect(result.failedCount).toBe(0);
                expect(getIntroducedUnreachableCode(code, result.code)).toEqual([]);
                expect(countAnnotatedCalls(result.code)).toBe(countAnnotatedCalls(code));
                expect(getIntroducedEsbuildMessages(code, result.code, compileOptions)).toEqual([]);
            },
        );
    });

    describe('TypeScript', () => {
        const corpusFiles = getCorpusFiles(TYPESCRIPT_PACKAGES);

        test('should find files in each package', () => {
            const foundPackages = corpusFiles.map(({ packageName }) => packageName);
            const expectedPackages = TYPESCRIPT_PACKAGES.map(({ name }) => name);
            const distinctFoundPackages = new Set(foundPackages);

            expect([...distinctFoundPackages]).toEqual(expectedPackages);
        });

        test.each(corpusFiles)('should keep $description building', ({ filePath, packageRoot }) => {
            const code = readFileSync(filePath);
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                filePath,
                repositoryRoot: packageRoot,
            });
            const compileOptions = getCompileOptions(filePath);

            expect(result.failedCount).toBe(0);
            expect(getIntroducedEsbuildMessages(code, result.code, compileOptions)).toEqual([]);
        });
    });
});

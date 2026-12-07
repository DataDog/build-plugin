// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    TrackedFilesMatcher,
    cleanSource,
    cleanSourceLikeIntake,
} from '@dd/internal-git-plugin/trackedFilesMatcher';
import { addFixtureFiles } from '@dd/tests/_jest/helpers/mocks';

jest.mock('@dd/core/helpers/fs', () => {
    const original = jest.requireActual('@dd/core/helpers/fs');
    return {
        ...original,
        readFileSync: jest.fn(),
    };
});

describe('Git Plugin TrackedFilesMatcher', () => {
    describe('cleanSource', () => {
        const cases = [
            {
                description: 'strip webpack prefix',
                source: 'webpack:///./src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'strip webpack prefix with a namespace',
                source: 'webpack://web-ui/./src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'strip up to the last relative bit',
                source: 'webpack:///abc/./folder1/src.js',
                projectPath: '',
                expected: 'folder1/src.js',
            },
            {
                description: 'strip rspack project prefix',
                source: 'rspack:///[project]/src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'strip turbopack project prefix',
                source: 'turbopack:///[project]/src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'strip leading relative bits',
                source: '../../src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'normalize backslashes',
                source: '.\\src\\a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
            {
                description: 'strip the project path',
                source: 'webpack:///home/bob/repo/src/a.js',
                projectPath: '/home/bob/repo',
                expected: 'src/a.js',
            },
            {
                description: 'keep other schemes',
                source: 'file:///src/a.js',
                projectPath: '',
                expected: 'file:///src/a.js',
            },
            {
                description: 'keep query parameters',
                source: 'webpack:///./src/a.vue?821e',
                projectPath: '',
                expected: 'src/a.vue?821e',
            },
            {
                description: 'keep catch-all route segments',
                source: 'webpack://_N_E/./src/app/[...slug]/page.tsx',
                projectPath: '',
                expected: 'src/app/[...slug]/page.tsx',
            },
            {
                description: 'keep optional catch-all route segments',
                source: 'webpack://_N_E/./pages/[[...slug]].tsx',
                projectPath: '',
                expected: 'pages/[[...slug]].tsx',
            },
            {
                description: 'keep catch-all route segments after the turbopack project prefix',
                source: 'turbopack:///[project]/src/app/[...slug]/page.tsx',
                projectPath: '',
                expected: 'src/app/[...slug]/page.tsx',
            },
            {
                description: 'keep the leading dot of a dot folder',
                source: 'webpack:///./.storybook/preview.ts',
                projectPath: '',
                expected: '.storybook/preview.ts',
            },
            {
                description: 'keep the leading dot of a dot folder after a namespace',
                source: 'webpack://storybook/./.storybook/preview.ts',
                projectPath: '',
                expected: '.storybook/preview.ts',
            },
            {
                description:
                    'keep the leading dot of a dot folder after the turbopack project prefix',
                source: 'turbopack:///[project]/.config/a.ts',
                projectPath: '',
                expected: '.config/a.ts',
            },
            {
                description: 'strip a parent segment after the rspack project prefix',
                source: 'rspack:///[project]/../src/a.js',
                projectPath: '',
                expected: 'src/a.js',
            },
        ];

        test.each(cases)('should $description', ({ source, projectPath, expected }) => {
            expect(cleanSource(source, projectPath)).toBe(expected);
        });
    });
    describe('cleanSourceLikeIntake', () => {
        const cases = [
            {
                description: 'strip webpack prefix',
                source: 'webpack:///./src/a.js',
                expected: 'src/a.js',
            },
            {
                description: 'strip turbopack project prefix',
                source: 'turbopack:///[project]/src/a.js',
                expected: 'src/a.js',
            },
            {
                description: 'strip up to repeated slashes',
                source: 'webpack:///./src///file.ts',
                expected: 'file.ts',
            },
            {
                description: 'drop the leading dot of a dot folder',
                source: 'webpack:///./.storybook/preview.ts',
                expected: 'storybook/preview.ts',
            },
            {
                description: 'keep the rspack prefix',
                source: 'rspack:///[project]/src/a.js',
                expected: 'rspack:///[project]/src/a.js',
            },
        ];

        test.each(cases)('should $description', ({ source, expected }) => {
            expect(cleanSourceLikeIntake(source, '')).toBe(expected);
        });
    });
    describe('matchSources', () => {
        const cases = [
            {
                description: 'match the exact path',
                sources: ['webpack:///./src/file.ts'],
                trackedFiles: ['src/file.ts', 'other/file.ts'],
                expected: ['src/file.ts'],
            },
            {
                description: 'match a tracked file ending with the path',
                sources: ['webpack:///./src/file.ts'],
                trackedFiles: ['packages/a/src/file.ts', 'packages/a/lib/file.ts'],
                expected: ['packages/a/src/file.ts'],
            },
            {
                description: 'keep every ambiguous candidate',
                sources: ['webpack:///./src/file.ts'],
                trackedFiles: ['packages/a/src/file.ts', 'packages/b/src/file.ts'],
                expected: ['packages/a/src/file.ts', 'packages/b/src/file.ts'],
            },
            {
                description: 'not match a tracked file in another folder',
                sources: ['webpack:///./src/file.ts'],
                trackedFiles: ['path/to/file.ts'],
                expected: [],
            },
            {
                description: 'not match a partial folder name',
                sources: ['webpack:///./src/file.ts'],
                trackedFiles: ['mysrc/file.ts'],
                expected: [],
            },
            {
                description: 'match with and without the query parameter',
                sources: ['file.ts?abc123'],
                trackedFiles: ['file.ts', 'file.ts?abc123', 'src/file.ts'],
                expected: ['file.ts?abc123', 'file.ts', 'src/file.ts'],
            },
            {
                description: 'match a hidden file',
                sources: ['src/.file.ts'],
                trackedFiles: ['src/.file.ts', 'folder/.file.ts'],
                expected: ['src/.file.ts'],
            },
            {
                description: 'match catch-all routes and dot folders',
                sources: [
                    'webpack://_N_E/./src/app/[...slug]/page.tsx',
                    'webpack:///./.storybook/preview.ts',
                ],
                trackedFiles: [
                    'apps/web/src/app/[...slug]/page.tsx',
                    'apps/web/src/app/other/page.tsx',
                    '.storybook/preview.ts',
                    'storybook/preview.ts',
                ],
                expected: [
                    'apps/web/src/app/[...slug]/page.tsx',
                    '.storybook/preview.ts',
                    'storybook/preview.ts',
                ],
            },
            {
                description: 'match what the intake links for repeated slashes',
                sources: ['webpack:///./src///file.ts'],
                trackedFiles: ['src/file.ts', 'lib/file.ts', 'other.ts'],
                expected: ['src/file.ts', 'lib/file.ts'],
            },
            {
                description: 'match what the intake links for a dot folder',
                sources: ['webpack:///./.storybook/preview.ts'],
                trackedFiles: ['.storybook/preview.ts', 'pkg/storybook/preview.ts'],
                expected: ['.storybook/preview.ts', 'pkg/storybook/preview.ts'],
            },
            {
                description: 'match after stripping the project path',
                sources: ['webpack:///home/bob/repo/src/file.ts'],
                trackedFiles: ['src/file.ts', 'lib/file.ts'],
                projectPath: '/home/bob/repo',
                expected: ['src/file.ts'],
            },
            {
                description: 'not match a filename inside an archive',
                sources: [
                    'webpack:///./.yarn/cache/testfile.js-npm-1.2.3-abc1234567-abc1234567.zip/node_modules/testfile.js/testfile.js',
                ],
                trackedFiles: ['.yarn/cache/testfile.js-npm-1.1.1-abc1234567-abc1234567.zip'],
                expected: [],
            },
            {
                description: 'dedupe tracked files matched by several sources',
                sources: ['webpack:///./src/file.ts', 'src/file.ts', 'folder/other.ts'],
                trackedFiles: ['src/file.ts', 'file.ts', 'folder/other.ts'],
                expected: ['src/file.ts', 'folder/other.ts'],
            },
        ];

        test.each(cases)(
            'should $description',
            ({ sources, trackedFiles, projectPath = '', expected }) => {
                const matcher = new TrackedFilesMatcher(trackedFiles);
                expect(matcher.matchSources(sources, projectPath)).toStrictEqual(expected);
            },
        );
    });
    describe('matchFilenames', () => {
        test('should return every tracked file sharing a filename', () => {
            const sources = ['folder/file.ts', 'folder/other.ts'];
            const trackedFiles = ['src/file.ts', 'file.ts', 'src/other2.ts'];
            const matcher = new TrackedFilesMatcher(trackedFiles);
            expect(matcher.matchFilenames(sources)).toStrictEqual(['src/file.ts', 'file.ts']);
        });
    });
    describe('matchSourcemap', () => {
        const cases = [
            {
                description: 'return matching tracked files',
                content: JSON.stringify({ version: 3, sources: ['webpack:///./src/file.ts'] }),
                expected: ['src/file.ts'],
                calls: [],
            },
            {
                description: 'fall back to filename matching with a sourceRoot',
                content: JSON.stringify({
                    version: 3,
                    sourceRoot: '/app',
                    sources: ['lib/file.ts'],
                }),
                expected: ['src/file.ts'],
                calls: [],
            },
            {
                description: 'ignore an empty sourceRoot',
                content: JSON.stringify({ version: 3, sourceRoot: '', sources: ['lib/file.ts'] }),
                expected: undefined,
                calls: [['lib/file.ts not in the tracked files.']],
            },
            {
                description: 'report missing sources',
                content: JSON.stringify({ version: 3, mappings: 'AAAA' }),
                expected: undefined,
                calls: [[`Missing 'sources' field in sourcemap.`]],
            },
            {
                description: 'report empty sources',
                content: JSON.stringify({ version: 3, sources: [] }),
                expected: undefined,
                calls: [[`Empty 'sources' field in sourcemap.`]],
            },
            {
                description: 'report sources not in the tracked files',
                content: JSON.stringify({ version: 3, sources: ['other.ts'] }),
                expected: undefined,
                calls: [['other.ts not in the tracked files.']],
            },
        ];

        test.each(cases)('should $description', ({ content, expected, calls }) => {
            addFixtureFiles({ 'fixture.js.map': content });
            const matcher = new TrackedFilesMatcher(['src/file.ts', 'src/other2.ts']);
            const onSourcesNotFound = jest.fn();
            const files = matcher.matchSourcemap('fixture.js.map', '', onSourcesNotFound);
            expect(files).toStrictEqual(expected);
            expect(onSourcesNotFound.mock.calls).toStrictEqual(calls);
        });
    });
});

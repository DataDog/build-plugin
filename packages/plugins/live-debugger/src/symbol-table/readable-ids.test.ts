// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import { READABLE_FUNCTION_IDS_KEY } from '../constants';
import { hashFunctionId } from '../transform/functionId';

import { createReadableIdStore, viteWorkerReadableIds } from './readable-ids';

const READABLE_ID = 'app/src/a.js;add';
const READABLE_IDS = { [hashFunctionId(READABLE_ID)]: READABLE_ID };

// The build context of a transform that has no module to keep the readable IDs with.
const BUILD_CONTEXT: UnpluginBuildContext = {
    addWatchFile: jest.fn(),
    emitFile: jest.fn(),
    getWatchFiles: () => [],
    parse: jest.fn(),
};

describe('createReadableIdStore', () => {
    const cases: {
        description: string;
        bundlerName: BundlerName;
        isTableNeeded: boolean;
        expected: { meta: object | undefined; inMemory: [string, string][] };
    }[] = [
        {
            description: 'return them as meta for Rollup',
            bundlerName: 'rollup',
            isTableNeeded: true,
            expected: { meta: { [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS }, inMemory: [] },
        },
        {
            description: 'return them as meta for Vite, even when the build does not need them',
            bundlerName: 'vite',
            isTableNeeded: false,
            expected: { meta: { [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS }, inMemory: [] },
        },
        {
            description: 'keep them in memory for esbuild',
            bundlerName: 'esbuild',
            isTableNeeded: true,
            expected: { meta: undefined, inMemory: Object.entries(READABLE_IDS) },
        },
        {
            description: 'not keep them in memory when the build does not need them',
            bundlerName: 'esbuild',
            isTableNeeded: false,
            expected: { meta: undefined, inMemory: [] },
        },
        {
            description: 'keep them in memory for webpack transforms without a module',
            bundlerName: 'webpack',
            isTableNeeded: true,
            expected: { meta: undefined, inMemory: Object.entries(READABLE_IDS) },
        },
    ];

    test.each(cases)('Should $description.', ({ bundlerName, isTableNeeded, expected }) => {
        const store = createReadableIdStore({
            bundlerName,
            isTableNeeded: () => isTableNeeded,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });

        const meta = store.keep(BUILD_CONTEXT, READABLE_IDS);
        const inMemory = [...store.getReadableIds()];

        expect(meta).toEqual(expected.meta);
        expect(inMemory).toEqual(expected.inMemory);
    });

    test('Should give a Vite build the readable IDs of the worker builds it runs.', () => {
        viteWorkerReadableIds.clear();
        // The worker's own plugin instance doesn't upload symbols.
        const workerStore = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => false,
            isViteWorkerBuild: () => true,
            isInstrumented: () => true,
        });
        const pageStore = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });

        workerStore.keep(BUILD_CONTEXT, READABLE_IDS);
        const pageReadableIds = [...pageStore.getReadableIds()];
        viteWorkerReadableIds.clear();

        expect(pageReadableIds).toEqual(Object.entries(READABLE_IDS));
    });
});

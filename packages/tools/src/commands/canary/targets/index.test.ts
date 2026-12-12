// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';

import type { CanaryTarget } from '../types';
import { CANARY_VARIANTS, INSTRUMENTED_VARIANTS } from '../types';

import { getCanaryTarget, getCanaryTargetNames } from './index';

const ROOT = '/target';

const targets = getCanaryTargetNames().flatMap((name): CanaryTarget[] => {
    const target = getCanaryTarget(name);
    return target ? [target] : [];
});

const phaseCases = targets.flatMap((target) => {
    const phases = target.getPhases(ROOT);
    return phases.map((phase) => ({ description: `${target.id} ${phase.id}`, phase }));
});

describe('Canary targets', () => {
    test.each(phaseCases)(
        'should have the $description builds write their symbols outside every output root',
        ({ phase }) => {
            const outputRoots = CANARY_VARIANTS.flatMap((variant) => {
                return phase.getArtifactSpec(ROOT, variant).roots;
            });
            const symbolsInOutput = INSTRUMENTED_VARIANTS.flatMap((variant) => {
                const symbolsPath = phase.getSymbolsPath(ROOT, variant);
                const roots = outputRoots.filter((outputRoot) => {
                    return isInsideDirectory(symbolsPath, outputRoot);
                });
                return roots.map((outputRoot) => `${symbolsPath} in ${outputRoot}`);
            });

            // Live Debugger refuses to write symbols inside the output directory.
            expect(outputRoots).not.toHaveLength(0);
            expect(symbolsInOutput).toEqual([]);
        },
    );

    test.each(targets)('should give each instrumented build of $id its own symbols', (target) => {
        const phases = target.getPhases(ROOT);
        const symbolsPaths = phases.flatMap((phase) => {
            return INSTRUMENTED_VARIANTS.map((variant) => phase.getSymbolsPath(ROOT, variant));
        });
        const uniquePaths = new Set(symbolsPaths);

        expect(uniquePaths.size).toBe(symbolsPaths.length);
    });
});

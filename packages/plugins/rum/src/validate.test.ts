// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { defaultPluginOptions, mockLogger } from '@dd/tests/_jest/helpers/mocks';
import { createFilter } from '@rollup/pluginutils';

import type { SourceCodeContextOptions } from './types';
import {
    validateOptions,
    validatePrivacyOptions,
    validateSourceCodeContextOptions,
} from './validate';

describe('Test privacy plugin option exclude regex', () => {
    let filter: (path: string) => boolean;
    const testCases = [
        { description: 'exclude .preval files', path: '.preval.js', expected: false },
        { description: 'exclude node_modules', path: '/node_modules/test.js', expected: false },
        {
            description: 'exclude all files that start with special characters',
            path: '!test.js',
            expected: false,
        },
        {
            description: 'exclude all files that start with special characters',
            path: '@test.js',
            expected: false,
        },
    ];

    beforeAll(() => {
        const pluginOptions = { ...defaultPluginOptions, rum: { privacy: {} } };
        const { config } = validatePrivacyOptions(pluginOptions);
        filter = createFilter(config?.include, config?.exclude);
    });

    test.each(testCases)('Should $description', ({ path, expected }) => {
        expect(filter(path)).toBe(expected);
    });
});

describe('sourceCodeContext validation', () => {
    test('should return empty result when not configured', () => {
        const pluginOptions = { ...defaultPluginOptions, rum: {} };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toBeUndefined();
    });

    test('should accept when only service is provided (version optional)', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            rum: { sourceCodeContext: { service: 'checkout' } },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual(expect.objectContaining({ service: 'checkout' }));
    });

    test('should accept debug ID injection', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            rum: { sourceCodeContext: { debugId: true } as const },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ debugId: true });
    });

    test('should preserve service and version when debug ID injection is enabled', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            rum: {
                sourceCodeContext: {
                    debugId: true,
                    service: 'checkout',
                    version: '1.2.3',
                } as const,
            },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({
            debugId: true,
            service: 'checkout',
            version: '1.2.3',
        });
    });

    test('should allow debug ID and service/version identities together in types', () => {
        const mixedIdentity: SourceCodeContextOptions = {
            debugId: true,
            service: 'checkout',
            version: '1.2.3',
        };
        expect(mixedIdentity).toBeDefined();
    });

    test('should fall back to metadata.version for combined debug ID and service context', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { version: '1.2.3' },
            rum: { sourceCodeContext: { debugId: true, service: 'checkout' } as const },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({
            debugId: true,
            service: 'checkout',
            version: '1.2.3',
        });
    });

    test('should error when service is missing', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            rum: { sourceCodeContext: { version: '1.2.3' } as any },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toEqual(
            expect.arrayContaining([expect.stringContaining('"rum.sourceCodeContext.service"')]),
        );
    });

    test('should fall back to metadata.service when sourceCodeContext.service is unset', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { service: 'checkout', version: '1.2.3' },
            rum: { sourceCodeContext: {} },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ service: 'checkout', version: '1.2.3' });
    });

    test('should fall back to metadata.service, but not metadata.version, alongside a debug ID', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { service: 'checkout', version: '1.2.3' },
            rum: { sourceCodeContext: { debugId: true } as const },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ debugId: true, service: 'checkout', version: undefined });
    });

    test('should prefer an explicit sourceCodeContext.service over metadata.service', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { service: 'checkout' },
            rum: { sourceCodeContext: { service: 'cart' } },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ service: 'cart', version: undefined });
    });

    test('should fall back to metadata.version when sourceCodeContext.version is unset', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { version: '1.2.3' },
            rum: { sourceCodeContext: { service: 'checkout' } },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ service: 'checkout', version: '1.2.3' });
    });

    test('should prefer an explicit sourceCodeContext.version over metadata.version', () => {
        const pluginOptions = {
            ...defaultPluginOptions,
            metadata: { version: '1.2.3' },
            rum: { sourceCodeContext: { service: 'checkout', version: '4.5.6' } },
        };
        const result = validateSourceCodeContextOptions(pluginOptions);
        expect(result.errors).toHaveLength(0);
        expect(result.config).toEqual({ service: 'checkout', version: '4.5.6' });
    });
});

describe('previewWidget validation', () => {
    test('Should fill in the defaults', () => {
        const config = validateOptions(
            { ...defaultPluginOptions, rum: { previewWidget: { version: 'abc1234' } } },
            mockLogger,
        );
        expect(config.previewWidget).toEqual({
            enable: true,
            version: 'abc1234',
            site: defaultPluginOptions.auth.site,
            minSessions: 100,
        });
    });

    test('Should tag and keep every preview session when the plugin initializes RUM', () => {
        const config = validateOptions(
            {
                ...defaultPluginOptions,
                rum: {
                    sdk: { applicationId: 'app-id', clientToken: 'token', sessionSampleRate: 10 },
                    previewWidget: { version: 'abc1234' },
                },
            },
            mockLogger,
        );
        expect(config.sdk).toEqual(
            expect.objectContaining({ env: 'preview', version: 'abc1234', sessionSampleRate: 100 }),
        );
    });

    test('Should leave the SDK untouched without the preview widget', () => {
        const config = validateOptions(
            {
                ...defaultPluginOptions,
                rum: { sdk: { applicationId: 'app-id', clientToken: 'token', env: 'prod' } },
            },
            mockLogger,
        );
        expect(config.previewWidget).toBeUndefined();
        expect(config.sdk?.env).toBe('prod');
    });
});

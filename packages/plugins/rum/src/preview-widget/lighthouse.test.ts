// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { addFailingAudits, getFailingAccessibilityAudits } from './lighthouse';

const report = {
    categories: {
        accessibility: {
            auditRefs: [
                { id: 'color-contrast' },
                { id: 'button-name' },
                { id: 'label' },
                { id: 'aria-allowed-attr' },
            ],
        },
        performance: { auditRefs: [{ id: 'largest-contentful-paint' }] },
    },
    audits: {
        'color-contrast': { score: 0, scoreDisplayMode: 'binary' },
        'button-name': { score: 1, scoreDisplayMode: 'binary' },
        label: { score: null, scoreDisplayMode: 'notApplicable' },
        'aria-allowed-attr': { score: 0.5, scoreDisplayMode: 'numeric' },
        'largest-contentful-paint': { score: 0, scoreDisplayMode: 'numeric' },
    },
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Preview widget Lighthouse audits', () => {
    test('Should list failing accessibility audits only', () => {
        expect(getFailingAccessibilityAudits(report)).toEqual([
            'color-contrast',
            'aria-allowed-attr',
        ]);
    });

    test('Should read the report from the signed artifacts URL without Datadog keys', async () => {
        const fetchImpl = jest.fn(async (url: string) =>
            url.includes('/artifacts')
                ? json('https://storage.example/blob?sig=1')
                : json({ stepArtifacts: [{ lighthouseReport: report }] }),
        );
        const baseline = {
            views: {
                '/a': { lighthouse: { a11y: 85, testId: 'abc-def-ghi', resultId: '123' } },
                '/b': { sessions: 3 },
            },
        };

        const warnings = await addFailingAudits(
            baseline,
            'https://api.datad0g.com',
            { apiKey: 'api', appKey: 'app' },
            fetchImpl as unknown as typeof fetch,
        );

        expect(warnings).toEqual([]);
        expect(baseline.views['/a'].lighthouse).toEqual(
            expect.objectContaining({ failingAudits: ['color-contrast', 'aria-allowed-attr'] }),
        );
        const [artifactsCall, blobCall] = fetchImpl.mock.calls as unknown as Array<
            [string, { method?: string; headers?: Record<string, string> }]
        >;
        expect(artifactsCall[0]).toBe(
            'https://api.datad0g.com/api/v1/synthetics/browser/tests/abc-def-ghi/results/123/artifacts',
        );
        expect(artifactsCall[1].method).toBe('POST');
        expect(artifactsCall[1].headers).toEqual(
            expect.objectContaining({ 'DD-API-KEY': 'api', 'DD-APPLICATION-KEY': 'app' }),
        );
        expect(blobCall[0]).toBe('https://storage.example/blob?sig=1');
        expect(blobCall[1].headers).toBeUndefined();
    });

    test('Should keep the score when the report cannot be read', async () => {
        const fetchImpl = jest.fn(async () => json({ errors: ['Forbidden'] }, 403));
        const baseline = {
            views: { '/a': { lighthouse: { a11y: 85, testId: 'abc', resultId: '1' } } },
        };

        const warnings = await addFailingAudits(
            baseline,
            'https://api.datad0g.com',
            { apiKey: 'api', appKey: 'app' },
            fetchImpl as unknown as typeof fetch,
        );

        expect(warnings).toEqual([expect.stringContaining('/a')]);
        expect(baseline.views['/a'].lighthouse).toEqual({ a11y: 85, testId: 'abc', resultId: '1' });
    });
});

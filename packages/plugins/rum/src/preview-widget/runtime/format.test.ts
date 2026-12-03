// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    diffAudits,
    formatBytes,
    formatDurationDelta,
    getHeaviestScripts,
    summarizeResources,
    toLiveResource,
    formatDelta,
    formatMetric,
    getPreviewQuery,
    getSessionsUrl,
    getSeverity,
    getViewBaseline,
    isLcpUnavailable,
    parseBaseline,
    shortSelector,
    toLiveView,
} from './format';

describe('Preview widget format', () => {
    test.each([
        [2800, 2100, 'bad'],
        [2200, 2100, 'ok'],
        [2000, 2100, 'ok'],
        [1800, 2100, 'good'],
    ] as const)('Should rate %s against a %s baseline as %s', (live, base, expected) => {
        expect(getSeverity(live, base)).toBe(expected);
    });

    test.each([
        ['lcp', 2800, 2100, '2.8 s', '+0.7 s'],
        ['lcp', 640, 700, '640 ms', '-60 ms'],
        ['inp', 180, 190, '180 ms', '-10 ms'],
        ['cls', 0.04, 0.03, '0.04', '+0.01'],
    ] as const)('Should format %s %s vs %s', (metric, live, base, value, delta) => {
        expect(formatMetric(metric, live)).toBe(value);
        expect(formatDelta(metric, live, base)).toBe(delta);
    });

    test('Should only return a view baseline above the session threshold', () => {
        const baseline = parseBaseline({
            views: { '/a': { sessions: 500, lcp_p75_ms: 1 }, '/b': { sessions: 20 } },
        });
        expect(getViewBaseline(baseline, '/a', 100)).toEqual({ sessions: 500, lcp_p75_ms: 1 });
        expect(getViewBaseline(baseline, '/b', 100)).toBeUndefined();
        expect(getViewBaseline(baseline, '/c', 100)).toBeUndefined();
    });

    test('Should reject a baseline without views', () => {
        expect(() => parseBaseline({ service: 'web-ui' })).toThrow('"views"');
    });

    test('Should read vitals and attribution from a view event', () => {
        expect(
            toLiveView({
                type: 'view',
                view: {
                    id: 'view-id',
                    url: 'https://app.datadoghq.com/rum/explorer?query=x',
                    largest_contentful_paint: 2_800_000_000,
                    cumulative_layout_shift: 0.04,
                    error: { count: 2 },
                    performance: { lcp: { target_selector: 'img.hero' } },
                },
            }),
        ).toEqual(
            expect.objectContaining({
                name: '/rum/explorer',
                lcpMs: 2800,
                inpMs: undefined,
                cls: 0.04,
                lcpTarget: 'img.hero',
                errorCount: 2,
            }),
        );
    });

    test('Should link to the preview sessions in the explorer', () => {
        expect(getSessionsUrl('datad0g.com', getPreviewQuery('abc123', 'sid'))).toBe(
            'https://dd.datad0g.com/rum/sessions?query=env%3Apreview%20version%3Aabc123%20%40session.id%3Asid',
        );
        expect(getSessionsUrl('datadoghq.eu', getPreviewQuery('abc123'))).toBe(
            'https://app.datadoghq.eu/rum/sessions?query=env%3Apreview%20version%3Aabc123',
        );
    });

    test('Should keep the end of a long selector', () => {
        expect(shortSelector('#app>DIV.a>DIV.b>P.c')).toBe('…>DIV.b>P.c');
        expect(shortSelector('button.pay')).toBe('button.pay');
    });

    test('Should mark only rules missing from production as new', () => {
        const violations = [
            { id: 'color-contrast', nodes: [{ target: ['a'] }] },
            { id: 'button-name', nodes: [{ target: ['b'] }] },
        ];
        expect(diffAudits(violations, ['color-contrast']).map((f) => [f.id, f.isNew])).toEqual([
            ['button-name', true],
            ['color-contrast', false],
        ]);
        expect(diffAudits(violations, undefined).some((f) => f.isNew)).toBe(false);
    });

    test('Should only give up on LCP for in-app navigations', () => {
        const view = { id: 'v', name: '/a', errorCount: 0 };
        expect(isLcpUnavailable({ ...view, loadingType: 'route_change' })).toBe(true);
        expect(isLcpUnavailable({ ...view, loadingType: 'initial_load' })).toBe(false);
        expect(isLcpUnavailable({ ...view, loadingType: 'route_change', lcpMs: 900 })).toBe(false);
    });

    test.each([
        [512, '512 B'],
        [1536, '1.5 KB'],
        [250 * 1024, '250 KB'],
        [3 * 1024 * 1024, '3 MB'],
    ])('Should format %s bytes as %s', (bytes, expected) => {
        expect(formatBytes(bytes)).toBe(expected);
    });

    test('Should sign page load deltas', () => {
        expect(formatDurationDelta(3100, 2400)).toBe('+700 ms');
        expect(formatDurationDelta(1200, 2400)).toBe('-1.2 s');
    });

    test('Should treat zero sizes as hidden by the browser', () => {
        const resource = (overrides: object) =>
            toLiveResource({
                type: 'resource',
                resource: { type: 'js', url: 'https://a/x.js', duration: 5e6, ...overrides },
            });
        expect(resource({ decoded_body_size: 0, transfer_size: 0 })).toEqual(
            expect.objectContaining({ decodedBytes: undefined, cached: false, durationMs: 5 }),
        );
        expect(resource({ decoded_body_size: 2048, transfer_size: 0 })).toEqual(
            expect.objectContaining({ decodedBytes: 2048, transferBytes: 0, cached: true }),
        );
    });

    test('Should summarize scripts and list the heaviest first', () => {
        const resources = [
            { url: 'a.js', type: 'js', decodedBytes: 100, transferBytes: 40, cached: false },
            { url: 'b.js', type: 'js', decodedBytes: 300, transferBytes: 0, cached: true },
            { url: 'c.js', type: 'js', cached: false, durationMs: 9 },
            { url: 'd.css', type: 'css', decodedBytes: 50, transferBytes: 50, cached: false },
        ];
        expect(summarizeResources(resources, 'js')).toEqual({
            count: 3,
            decodedBytes: 400,
            transferBytes: 40,
            cached: 1,
            unsized: 1,
        });
        expect(getHeaviestScripts(resources).map((r) => r.url)).toEqual(['b.js', 'a.js', 'c.js']);
    });
});

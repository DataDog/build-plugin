// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getContextMock, getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
    fetchBaseline,
    getBaselineQueryUrl,
    getPreviewWidgetInjection,
    loadBaseline,
    mergeBaselines,
    PREVIEW_GLOBAL,
} from './index';

describe('Preview widget injection', () => {
    let buildRoot: string;
    const log = getMockLogger({ warn: jest.fn() });
    const options = {
        enable: true as const,
        version: 'abc1234',
        site: 'datadoghq.com',
        minSessions: 100,
    };

    beforeEach(() => {
        buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-preview-widget-'));
    });

    afterEach(() => {
        fs.rmSync(buildRoot, { recursive: true, force: true });
    });

    const inject = async (baseline?: string) => {
        const value = getPreviewWidgetInjection(
            { ...options, baseline },
            getContextMock({ buildRoot }),
            log,
            '/plugin/dist/rum-preview-widget.mjs',
        ) as () => Promise<string>;
        const loader = await value();
        const modulePath = JSON.parse(loader.match(/import\(("[^"]+")\)/)![1]);
        return { loader, module: fs.readFileSync(modulePath, 'utf-8') };
    };

    test('Should lazy load a module that inlines the baseline', async () => {
        fs.writeFileSync(path.join(buildRoot, 'baseline.json'), '{"views":{"/a":{"sessions":1}}}');
        const { loader, module } = await inject('baseline.json');

        expect(loader).toContain(`globalThis["${PREVIEW_GLOBAL}"]`);
        expect(loader).toContain('"version":"abc1234"');
        expect(loader).not.toMatch(/^import /m);
        expect(module).toContain('from "/plugin/dist/rum-preview-widget.mjs"');
        expect(module).toContain('Promise.resolve({"views":{"/a":{"sessions":1}}})');
    });

    test('Should build the widget with a failing baseline when the file is missing', async () => {
        const { module } = await inject('missing.json');

        expect(module).toContain('Promise.reject(new Error(');
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('missing.json'));
    });
});

describe('Preview widget baseline query', () => {
    const query = {
        url: 'https://api.datad0g.com/api/unstable/rum/preview-widget/baseline',
        applicationId: 'app-id',
        views: ['/a', '/b'],
        headers: { 'X-Test': '1' },
    };

    test('Should build the query URL with defaults', () => {
        const url = new URL(getBaselineQueryUrl(query));
        expect(url.searchParams.get('application_id')).toBe('app-id');
        expect(url.searchParams.get('env')).toBe('prod');
        expect(url.searchParams.get('window')).toBe('7d');
        expect(url.searchParams.getAll('view')).toEqual(['/a', '/b']);
    });

    test('Should send the API and application keys and the extra headers', async () => {
        const fetchImpl = jest.fn(
            async () => new Response('{"views":{"/a":{"sessions":3}}}', { status: 200 }),
        );
        const result = await fetchBaseline(
            query,
            { apiKey: 'api', appKey: 'app' },
            fetchImpl as unknown as typeof fetch,
        );

        expect(result).toEqual({ data: { views: { '/a': { sessions: 3 } } }, warnings: [] });
        const [, init] = fetchImpl.mock.calls[0] as unknown as [
            string,
            { headers: Record<string, string> },
        ];
        const { headers } = init;
        expect(headers).toEqual(
            expect.objectContaining({
                'DD-API-KEY': 'api',
                'DD-APPLICATION-KEY': 'app',
                'X-Test': '1',
            }),
        );
    });

    test('Should not query without an application key', async () => {
        const fetchImpl = jest.fn();
        const result = await fetchBaseline(
            query,
            { apiKey: 'api' },
            fetchImpl as unknown as typeof fetch,
        );

        expect(result).toEqual({ error: expect.stringContaining('auth.appKey') });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('Should prefer the query keys over the build keys', async () => {
        const fetchImpl = jest.fn(async () => new Response('{"views":{}}', { status: 200 }));
        await loadBaseline(
            {
                enable: true,
                version: 'abc',
                site: 'datad0g.com',
                minSessions: 100,
                baselineQuery: { ...query, auth: { apiKey: 'sa-api', appKey: 'sa-app' } },
            },
            { auth: { site: 'datad0g.com', apiKey: 'ci-api', appKey: 'ci-app' }, buildRoot: '/' },
            fetchImpl as unknown as typeof fetch,
        );

        const [, init] = fetchImpl.mock.calls[0] as unknown as [
            string,
            { headers: Record<string, string> },
        ];
        expect(init.headers['DD-API-KEY']).toBe('sa-api');
        expect(init.headers['DD-APPLICATION-KEY']).toBe('sa-app');
    });

    test('Should keep file-only fields under the queried values', () => {
        expect(
            mergeBaselines(
                { views: { '/a': { sessions: 1, lighthouse: { a11y: 90 } } } },
                { env: 'prod', views: { '/a': { sessions: 5 }, '/b': { sessions: 2 } } },
            ),
        ).toEqual({
            env: 'prod',
            views: {
                '/a': { sessions: 5, lighthouse: { a11y: 90 } },
                '/b': { sessions: 2 },
            },
        });
    });
});

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getContextMock, getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getPreviewWidgetInjection, PREVIEW_GLOBAL } from './index';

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

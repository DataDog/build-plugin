// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

/**
 * Real production Vite builds of apps with backend functions wrapped in `withTriggers()` from a
 * stand-in `@datadog/apps-backend/triggers`, checking what lands in manifest.json and the package.
 */

import { datadogVitePlugin } from '@datadog/vite-plugin';
import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import JSZip from 'jszip';
import os from 'os';
import path from 'path';
import { build } from 'vite';

import { encodeQueryName } from '../backend/encodeQueryName';
import { ARCHIVE_FILENAME } from '../constants';

const SDK_FILES = {
    'node_modules/@datadog/apps-backend/package.json': JSON.stringify({
        name: '@datadog/apps-backend',
        type: 'module',
        exports: { './triggers': './triggers.js' },
    }),
    'node_modules/@datadog/apps-backend/triggers.js': `
        export function withTriggers(fn) {
            return fn;
        }`,
};

const HTML =
    '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>';

const MAIN = `
    import { plain, syncData } from './sync.backend';
    console.log(plain(), syncData({ full: false }));`;

async function buildApp(syncBackend: string, extraFiles: Record<string, string> = {}) {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dd-apps-triggers-'));
    const appRoot = path.join(workspace, 'app');
    const quiet = [
        jest.spyOn(console, 'warn').mockImplementation(() => {}),
        jest.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    try {
        const files = {
            'app/index.html': HTML,
            'app/main.ts': MAIN,
            'app/sync.backend.ts': syncBackend,
            ...extraFiles,
            ...SDK_FILES,
        };
        for (const [name, contents] of Object.entries(files)) {
            const filePath = path.join(workspace, name);
            // eslint-disable-next-line no-await-in-loop
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            // eslint-disable-next-line no-await-in-loop
            await fs.writeFile(filePath, contents);
        }
        await build({
            root: appRoot,
            configFile: false,
            logLevel: 'silent',
            build: { outDir: 'dist' },
            plugins: [datadogVitePlugin({ logLevel: 'error', apps: {} })],
        });
        const archive = await fs.readFile(path.join(appRoot, 'dist', ARCHIVE_FILENAME));
        const zip = await JSZip.loadAsync(archive);
        const manifest = await zip.file('manifest.json')?.async('string');
        if (!manifest) {
            throw new Error('Expected manifest.json in the app package.');
        }
        return { manifest: JSON.parse(manifest), zip };
    } finally {
        for (const spy of quiet) {
            spy.mockRestore();
        }
        await fs.rm(workspace, { recursive: true, force: true });
    }
}

const queryName = (name: string) => encodeQueryName({ relativePath: 'sync', name });

describe('Apps Plugin - backend function triggers from a real Vite build', () => {
    test('Should write triggers and args to manifest.json only for wrapped functions', async () => {
        const { manifest, zip } = await buildApp(`
            import { withTriggers } from '@datadog/apps-backend/triggers';

            export const syncData = withTriggers(
                async function syncData(args: { full: boolean }) {
                    return 'synced:' + args.full;
                },
                {
                    triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY', overlapBehavior: 'EXCLUSIVE_RUN' } }],
                    args: { full: true },
                } as const,
            );

            export function plain() {
                return 'plain';
            }`);

        expect(manifest.backend.functions).toEqual({
            [queryName('syncData')]: {
                allowedConnectionIds: [],
                connectionLabels: [],
                connectionLabelFallbacks: [],
                triggers: [
                    {
                        scheduleTrigger: {
                            rruleExpression: 'FREQ=HOURLY',
                            overlapBehavior: 'EXCLUSIVE_RUN',
                        },
                    },
                ],
                args: { full: true },
            },
            [queryName('plain')]: {
                allowedConnectionIds: [],
                connectionLabels: [],
                connectionLabelFallbacks: [],
            },
        });
        // A scheduled run calls the bundle with the trigger's args, as a frontend call would.
        const bundle = await zip.file(`backend/${queryName('syncData')}.js`)?.async('string');
        const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dd-apps-triggers-bundle-'));
        const bundlePath = path.join(bundleDir, 'bundle.mjs');
        try {
            await fs.writeFile(bundlePath, bundle ?? '');
            const script = `const { main } = await import(${JSON.stringify(bundlePath)}); process.stdout.write(await main({ backendFunctionArgs: [{ full: true }] }));`;
            const output = execFileSync(process.execPath, ['--input-type=module', '-e', script]);
            expect(output.toString()).toBe('synced:true');
        } finally {
            await fs.rm(bundleDir, { recursive: true, force: true });
        }
    });

    test('Should fail the build when a triggered function bundles to more than 1 MiB', async () => {
        const big = 'x'.repeat(1024 * 1024);
        await expect(
            buildApp(`
                import { withTriggers } from '@datadog/apps-backend/triggers';
                export const syncData = withTriggers(async () => '${big}', {
                    triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
                });
                export const plain = () => '${big}';`),
        ).rejects.toThrow(
            /Backend function "syncData" in \S+sync\.backend\.ts has triggers, so its bundled script must be at most 1 MiB/,
        );
    });

    test('Should fail the build for a config that is not a literal', async () => {
        await expect(
            buildApp(`
                import { withTriggers } from '@datadog/apps-backend/triggers';
                const triggers = [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }];
                export const syncData = withTriggers(async () => {}, { triggers });
                export const plain = () => {};`),
        ).rejects.toThrow(
            /withTriggers\(\) config of "syncData" in \S+sync\.backend\.ts: identifier "triggers" is not a literal/,
        );
    });

    test('Should fail the build when withTriggers is called in a module the .backend file re-exports', async () => {
        await expect(
            buildApp(`export { syncData, plain } from './jobs';`, {
                'app/jobs.ts': `
                    import { withTriggers } from '@datadog/apps-backend/triggers';
                    export const syncData = withTriggers(async () => {}, {
                        triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
                    });
                    export const plain = () => {};`,
            }),
        ).rejects.toThrow(
            /withTriggers\(\) in \S+jobs\.ts: call it in the \.backend file that exports the function/,
        );
    });

    test('Should fail the build when withTriggers is called in another .backend file it re-exports', async () => {
        await expect(
            buildApp(`export { syncData, plain } from './jobs.backend';`, {
                'app/jobs.backend.ts': `
                    import { withTriggers } from '@datadog/apps-backend/triggers';
                    export const syncData = withTriggers(async () => {}, {
                        triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
                    });
                    export const plain = () => {};`,
            }),
        ).rejects.toThrow(
            /withTriggers\(\) in \S+jobs\.backend\.ts: call it in the \.backend file that exports the function/,
        );
    });

    test('Should fail the build when withTriggers is called in a package the .backend file re-exports', async () => {
        await expect(
            buildApp(`export { syncData, plain } from 'jobs-pkg';`, {
                'node_modules/jobs-pkg/package.json': JSON.stringify({
                    name: 'jobs-pkg',
                    type: 'module',
                    main: './index.js',
                }),
                'node_modules/jobs-pkg/index.js': `
                    import { withTriggers } from '@datadog/apps-backend/triggers';
                    export const syncData = withTriggers(async () => {}, {
                        triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
                    });
                    export const plain = () => {};`,
            }),
        ).rejects.toThrow(
            /withTriggers\(\) in \S+jobs-pkg\/index\.js: call it in the \.backend file that exports the function/,
        );
    });

    test('Should fail the build for a withTriggers call in a .backend file with no exports', async () => {
        await expect(
            buildApp(`
                import { withTriggers } from '@datadog/apps-backend/triggers';
                const task = withTriggers(async () => {}, {
                    triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
                });`),
        ).rejects.toThrow(/calling it anywhere but as the value of an exported const/);
    });
});

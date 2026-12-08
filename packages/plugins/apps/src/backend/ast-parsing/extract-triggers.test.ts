// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    extractTriggerConfigs,
    rejectTriggersOutsideBackendFile,
} from '@dd/apps-plugin/backend/ast-parsing/extract-triggers';
import { analyzeModuleScope } from '@dd/apps-plugin/backend/ast-parsing/module-scope';
import { ensureProgram } from '@dd/apps-plugin/backend/ast-parsing/type-guards';
import { parseAst } from 'rollup/parseAst';

const FILE_PATH = '/project/src/sync.backend.ts';
const IMPORT = `import { withTriggers } from '@datadog/apps-backend/triggers';`;
const HOURLY = `{ triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }] }`;

function extract(code: string) {
    const program = ensureProgram(parseAst(code), FILE_PATH);
    const scope = analyzeModuleScope(program);
    return Object.fromEntries(extractTriggerConfigs(program, scope, FILE_PATH));
}

const withConfig = (config: string) =>
    `${IMPORT}\nexport const syncData = withTriggers(async function syncData(args) {}, ${config});`;

describe('Backend Functions - extractTriggerConfigs', () => {
    const cases = [
        {
            description: 'read the config of every exported const wrapped in withTriggers',
            code: `${IMPORT}
                export const syncData = withTriggers(async (args) => args, {
                    triggers: [{ scheduleTrigger: { rruleExpression: \`FREQ=HOURLY\`, overlapBehavior: 'EXCLUSIVE_RUN' } }],
                    args: { full: true, limit: -1, tags: ['a'], since: null },
                });
                export const nightly = withTriggers(function nightly() {}, {
                    triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=DAILY;BYHOUR=2' } }],
                });
                export function plain() {}`,
            expected: {
                syncData: {
                    triggers: [
                        {
                            scheduleTrigger: {
                                rruleExpression: 'FREQ=HOURLY',
                                overlapBehavior: 'EXCLUSIVE_RUN',
                            },
                        },
                    ],
                    args: { full: true, limit: -1, tags: ['a'], since: null },
                },
                nightly: {
                    triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=DAILY;BYHOUR=2' } }],
                },
            },
        },
        {
            description: 'find withTriggers imported under another name or through a namespace',
            code: `import { withTriggers as scheduled } from '@datadog/apps-backend/triggers';
                import * as triggers from '@datadog/apps-backend/triggers';
                export const a = scheduled(async () => {}, ${HOURLY});
                export const b = triggers.withTriggers(async () => {}, ${HOURLY});`,
            expected: {
                a: { triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }] },
                b: { triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }] },
            },
        },
        {
            description: 'ignore a withTriggers that is not imported from the triggers module',
            code: `import { withTriggers } from './local';
                export const syncData = withTriggers(async () => {}, ${HOURLY});`,
            expected: {},
        },
    ];

    test.each(cases)('Should $description', ({ code, expected }) => {
        expect(extract(code)).toEqual(expected);
    });

    const errors = [
        {
            description: 'an identifier in the config',
            code: withConfig(`{ triggers: [{ scheduleTrigger: { rruleExpression: RULE } }] }`),
            expected: `withTriggers() config of "syncData" in ${FILE_PATH}: identifier "RULE" is not a literal.`,
        },
        {
            description: 'a spread in the config',
            code: withConfig(`{ ...base, triggers: [] }`),
            expected: `withTriggers() config of "syncData" in ${FILE_PATH}: spreads, getters, and methods are not supported.`,
        },
        {
            description: 'a call in the config',
            code: withConfig(`{ triggers: makeTriggers() }`),
            expected: 'CallExpression is not a literal.',
        },
        {
            description: 'a template literal with expressions',
            code: withConfig(
                `{ triggers: [{ scheduleTrigger: { rruleExpression: \`FREQ=\${freq}\` } }] }`,
            ),
            expected: 'template literal with expressions is not a literal.',
        },
        {
            description: 'a config passed as a variable',
            code: withConfig('config'),
            expected: 'identifier "config" is not a literal.',
        },
        {
            description: 'an empty triggers array',
            code: withConfig('{ triggers: [] }'),
            expected: 'triggers must be a non-empty array.',
        },
        {
            description: 'missing triggers',
            code: withConfig('{ args: {} }'),
            expected: 'triggers must be a non-empty array.',
        },
        {
            description: 'two triggers',
            code: withConfig(
                `{ triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }, { scheduleTrigger: { rruleExpression: 'FREQ=DAILY' } }] }`,
            ),
            expected: 'only one trigger per function is supported.',
        },
        {
            description: 'startStepNames',
            code: withConfig(
                `{ triggers: [{ startStepNames: ['a'], scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }] }`,
            ),
            expected: 'triggers[0].startStepNames is set by Datadog; remove it.',
        },
        {
            description: 'another trigger kind',
            code: withConfig(`{ triggers: [{ monitorTrigger: {} }] }`),
            expected: 'triggers[0] must be a scheduleTrigger; "monitorTrigger" is not supported.',
        },
        {
            description: 'a missing rruleExpression',
            code: withConfig(`{ triggers: [{ scheduleTrigger: {} }] }`),
            expected: 'rruleExpression must be a non-empty string.',
        },
        {
            description: 'an unknown overlapBehavior',
            code: withConfig(
                `{ triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY', overlapBehavior: 'QUEUE' } }] }`,
            ),
            expected: `overlapBehavior must be 'EXCLUSIVE_RUN' or 'OVERLAP_ALLOWED'.`,
        },
        {
            description: 'args that are not an object',
            code: withConfig(
                `{ triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }], args: [1] }`,
            ),
            expected: 'args must be an object.',
        },
        {
            description: 'an unknown config field',
            code: withConfig(
                `{ triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }], arg: {} }`,
            ),
            expected: 'unknown field "arg".',
        },
        {
            description: 'a call that is not the value of an exported const',
            code: `${IMPORT}\nconst syncData = withTriggers(async () => {}, ${HOURLY});\nexport { syncData };`,
            expected: 'calling it anywhere but as the value of an exported const is not supported.',
        },
        {
            description: 'the function passed around instead of called',
            code: `${IMPORT}\nexport const wrap = withTriggers;`,
            expected: 'using the function other than by calling it is not supported.',
        },
        {
            description: 'an exported let',
            code: `${IMPORT}\nexport let syncData = withTriggers(async () => {}, ${HOURLY});`,
            expected: 'calling it anywhere but as the value of an exported const is not supported.',
        },
        {
            description: 'withTriggers destructured from a namespace',
            code: `import * as t from '@datadog/apps-backend/triggers';\nconst { withTriggers } = t;\nexport const syncData = withTriggers(async () => {}, ${HOURLY});`,
            expected: 'using the namespace other than to call withTriggers on it is not supported.',
        },
        {
            description: 'withTriggers read from a namespace by computed key',
            code: `import * as t from '@datadog/apps-backend/triggers';\nexport const syncData = t['withTriggers'](async () => {}, ${HOURLY});`,
            expected: 'using the namespace other than to call withTriggers on it is not supported.',
        },
        {
            description: 'a call without a config',
            code: `${IMPORT}\nexport const syncData = withTriggers(async () => {});`,
            expected: 'pass exactly a function and one config literal.',
        },
    ];

    test.each(errors)('Should reject $description', ({ code, expected }) => {
        expect(() => extract(code)).toThrow(expected);
    });
});

describe('Backend Functions - rejectTriggersOutsideBackendFile', () => {
    const check = (code: string, filePath: string) => () =>
        rejectTriggersOutsideBackendFile(ensureProgram(parseAst(code), filePath), filePath);

    test.each([
        IMPORT,
        `export { withTriggers } from '@datadog/apps-backend/triggers';`,
        `export * from '@datadog/apps-backend/triggers';`,
    ])('Should reject %s outside a .backend file', (code) => {
        expect(check(code, '/project/src/jobs.ts')).toThrow(
            'call it in the .backend file that exports the function.',
        );
    });

    test('Should allow the triggers module in a .backend file and other imports anywhere', () => {
        expect(check(IMPORT, FILE_PATH)).not.toThrow();
        expect(check(`import { x } from './local';`, '/project/src/jobs.ts')).not.toThrow();
    });
});

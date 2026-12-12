// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { readChunkDebugId, scanChunk } from './scan';

const DEBUG_ID = '0f5e4a5c-3b1d-4c8e-9a7f-1b2c3d4e5f60';

const ID_ONE = 'AaBbCcDdEeF1';
const ID_TWO = 'BbCcDdEeFfG2';
const ID_THREE = 'CcDdEeFfGgH3';
const ID_OUTER = 'OuterFnId001';
const ID_INNER = 'InnerFnId002';
const ID_SIBLING = 'SiblngFnId03';
const ID_OTHER = 'OtherFnId004';

describe('scanChunk', () => {
    const cases = [
        {
            description: 'read ES2020 optional-chaining and ES2015 member markers',
            code:
                `let p=globalThis.$dd?.${ID_ONE}?.();try{}catch(e){throw p?.$ddt(e),e}` +
                `let q=globalThis.$dd&&$dd.${ID_TWO};try{}catch(e){throw q&&q.$ddt(e),e}` +
                `let r=globalThis.$dd&&globalThis.$dd.${ID_THREE};try{}catch(e){throw r&&r.$ddt(e),e}`,
            expected: {
                functionIds: [ID_ONE, ID_TWO, ID_THREE],
                parentIndexes: [undefined, undefined, undefined],
                paired: true,
            },
        },
        {
            description: 'nest functions like brackets',
            code: `function a(){let p=globalThis.$dd?.${ID_OUTER}?.();try{const b=()=>{let q=globalThis.$dd?.${ID_INNER}?.();try{}catch(e){throw q?.$ddt(e),e}};}catch(e){throw p?.$ddt(e),e}}function c(){let r=globalThis.$dd?.${ID_SIBLING}?.();try{}catch(e){throw r?.$ddt(e),e}}`,
            expected: {
                functionIds: [ID_OUTER, ID_INNER, ID_SIBLING],
                parentIndexes: [undefined, 0, undefined],
                paired: true,
            },
        },
        {
            description: 'close functions built with Exception Replay on their catch hook',
            code: `let p=globalThis.$dd?.${ID_OUTER}?.();try{const b=()=>{let q=globalThis.$dd&&$dd.${ID_INNER};try{}catch(e){throw globalThis.$dc&&$dc.${ID_INNER}&&$dc.${ID_INNER}(e,q,{a},this),e}};}catch(e){throw globalThis.$dc?.${ID_OUTER}?.(e,p,0,this),e}`,
            expected: {
                functionIds: [ID_OUTER, ID_INNER],
                parentIndexes: [undefined, 0],
                paired: true,
            },
        },
        {
            description: 'ignore catch hook markers for other IDs or non-IDs in strings',
            code: `let p=globalThis.$dd?.${ID_ONE}?.();try{return "$dc.${ID_OTHER}(";}catch(e){throw p?.$ddt(e),e}`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: true,
            },
        },
        {
            description: 'ignore $ddt marker text inside strings and unrelated $ddt methods',
            code: `let p=globalThis.$dd?.${ID_ONE}?.();try{obj.$ddt(x);return "p.$ddt(" + "p.$ddt(e)";}catch(e){throw p?.$ddt(e),e}`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: true,
            },
        },
        {
            description: 'only close a function on its own catch hook',
            code: `let p=globalThis.$dd?.${ID_ONE}?.();try{}catch(e){globalThis.$dc?.${ID_OTHER}?.(e,p);throw globalThis.$dc?.${ID_ONE}?.(e,p),e}`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: true,
            },
        },
        {
            description: 'accept whitespace around the property access',
            code: `globalThis . $dd ?. ${ID_ONE} ; catch ( e ) { throw p ?. $ddt ( e ) , e }`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: true,
            },
        },
        {
            description: 'ignore bare $dd, other receivers, wrong lengths, and non-calls',
            code: `$dd.setAttribute;$dd.${ID_ONE};obj . $dd . ${ID_ONE};obj.$dd.${ID_ONE};x$dd.${ID_ONE};globalThis.$dd.shortId;globalThis.$dd.${ID_ONE}Extra;globalThis.$dd._underscored;function $ddt(a){}`,
            expected: {
                functionIds: [],
                parentIndexes: [],
                paired: true,
            },
        },
        {
            description: 'report a closing marker without an opening one',
            code: `catch(e){throw p?.$ddt(e),e}globalThis.$dd?.${ID_ONE}?.();catch(e){throw p?.$ddt(e),e}`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: false,
            },
        },
        {
            description: 'report an opening marker without a closing one',
            code: `globalThis.$dd?.${ID_ONE}?.();`,
            expected: {
                functionIds: [ID_ONE],
                parentIndexes: [undefined],
                paired: false,
            },
        },
    ];

    test.each(cases)('Should $description.', ({ code, expected }) => {
        const scan = scanChunk(code);
        const functionIds = scan.functions.map((scanned) => scanned.functionId);
        const parentIndexes = scan.functions.map((scanned) => scanned.parentIndex);

        expect(functionIds).toEqual(expected.functionIds);
        expect(parentIndexes).toEqual(expected.parentIndexes);
        expect(scan.paired).toBe(expected.paired);
    });

    test('Should record the offsets of both markers.', () => {
        const code = `let p=globalThis.$dd?.${ID_ONE}?.();try{}catch(e){throw p?.$ddt(e),e}`;
        const [scanned] = scanChunk(code).functions;

        expect(scanned.probeOffset).toBe(code.indexOf('globalThis.$dd'));
        expect(scanned.endOffset).toBe(code.indexOf('?.$ddt'));
    });
});

describe('readChunkDebugId', () => {
    const cases = [
        {
            description: 'read the debug ID of the runtime bootstrap',
            code: `globalThis.__DD_LIVE_DEBUGGER_BUILD__={"service":"checkout","debugId":"${DEBUG_ID}"}`,
            expected: DEBUG_ID,
        },
        {
            description: 'read the debug ID of a minified runtime bootstrap',
            code: `globalThis.__DD_LIVE_DEBUGGER_BUILD__={service:"checkout",debugId:'${DEBUG_ID}'}`,
            expected: DEBUG_ID,
        },
        {
            description: 'read the debug ID of a runtime bootstrap without a service',
            code: `globalThis.__DD_LIVE_DEBUGGER_BUILD__={"debugId":"${DEBUG_ID}"}`,
            expected: DEBUG_ID,
        },
        {
            description: 'read the debug ID of a runtime bootstrap from an older plugin',
            code: `globalThis.__DD_LIVE_DEBUGGER_BUILD__={"version":"1.0.0","debugId":"${DEBUG_ID}"}`,
            expected: DEBUG_ID,
        },
        {
            description: 'return undefined without a debug ID',
            code: `globalThis.__DD_LIVE_DEBUGGER_BUILD__={"service":"checkout"}`,
            expected: undefined,
        },
    ];

    test.each(cases)('Should $description.', ({ code, expected }) => {
        expect(readChunkDebugId(code)).toBe(expected);
    });
});

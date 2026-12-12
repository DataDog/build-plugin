// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { runInNewContext } from 'vm';

import { hashFunctionId } from './functionId';
import { transformCode } from './index';
import type { TransformOptions } from './index';

const BASE_OPTIONS: Omit<TransformOptions, 'code'> = {
    filePath: '/src/utils.ts',
    repositoryRoot: '/',
    honorSkipComments: false,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: true,
    hasUndefinedTopLevelThis: false,
};

interface CatchCall {
    functionId: string;
    error: unknown;
    handle: unknown;
    args: Record<string, unknown> | 0 | undefined;
    self: unknown;
}

type TestHandle = ((value?: unknown) => unknown) & {
    $ddt: (error: unknown) => void;
};

interface RunResult {
    catchCalls: CatchCall[];
    throwCalls: unknown[];
    output: Record<string, unknown>;
    // The callable invocation handle `$dd.<id>` returns.
    handle: TestHandle;
}

/**
 * Transform `code` and execute it with stubbed Browser Debugger SDK hooks.
 *
 * `hasProbe` controls whether `$dd.<id>` is defined for every function, and
 * `defineProbesHook: false` leaves `$dd` undefined (0 active probes or SDK absent).
 * `defineCatchHook: false` leaves `$dc` undefined, as before the SDK initializes or with an
 * SDK that predates Exception Replay. `script` runs after the transformed code and writes what the
 * test needs onto `out`.
 */
const runInstrumented = (
    code: string,
    script: string,
    {
        hasProbe = false,
        defineProbesHook = true,
        defineCatchHook = true,
        exceptionReplay = true,
        supportsOptionalChaining = true,
    }: {
        hasProbe?: boolean;
        defineProbesHook?: boolean;
        defineCatchHook?: boolean;
        exceptionReplay?: boolean;
        supportsOptionalChaining?: boolean;
    } = {},
): RunResult => {
    const transformed = transformCode({
        ...BASE_OPTIONS,
        exceptionReplay,
        supportsOptionalChaining,
        code,
    });
    const catchCalls: CatchCall[] = [];
    const throwCalls: unknown[] = [];
    const output: Record<string, unknown> = {};
    const handle: TestHandle = Object.assign((value?: unknown) => value, {
        $ddt: (error: unknown) => {
            throwCalls.push(error);
        },
    });
    const sandbox: Record<string, unknown> = {
        out: output,
    };
    if (defineProbesHook && hasProbe) {
        sandbox.$dd = new global.Proxy(
            {},
            {
                get: (_, prop) => (typeof prop === 'string' ? () => handle : undefined),
            },
        );
    } else if (defineProbesHook) {
        sandbox.$dd = {};
    }
    if (defineCatchHook) {
        sandbox.$dc = new global.Proxy(
            {},
            {
                get: (_, prop) => {
                    if (typeof prop !== 'string') {
                        return undefined;
                    }
                    return (
                        error: unknown,
                        invocationHandle: unknown,
                        args?: Record<string, unknown> | 0,
                        self?: unknown,
                    ) => {
                        catchCalls.push({
                            functionId: prop,
                            error,
                            handle: invocationHandle,
                            args,
                            self,
                        });
                    };
                },
            },
        );
    }

    runInNewContext(`${transformed.code}\n${script}`, sandbox);

    return { catchCalls, throwCalls, output, handle };
};

describe('Exception Replay catch hook', () => {
    it('should report each instrumented frame an exception leaves, innermost first', () => {
        const { catchCalls, output } = runInstrumented(
            [
                'function inner(value) { throw new Error("boom " + value); }',
                'function outer(a, b) { return inner(a + b); }',
            ].join('\n'),
            'try { outer(1, 2); } catch (error) { out.error = error; }',
        );

        expect(catchCalls.map(({ functionId, args }) => ({ functionId, args }))).toEqual([
            { functionId: hashFunctionId('src/utils.ts;inner'), args: { value: 3 } },
            { functionId: hashFunctionId('src/utils.ts;outer'), args: { a: 1, b: 2 } },
        ]);
        expect(catchCalls[0].error).toBe(output.error);
        expect(catchCalls[1].error).toBe(output.error);
    });

    it('should pass the receiver with a 0 placeholder when there are no parameters', () => {
        const { catchCalls, output } = runInstrumented(
            'const obj = { name: "cart", fail() { throw new Error("boom"); } };',
            'try { obj.fail(); } catch { out.obj = obj; }',
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0].self).toBe(output.obj);
        expect(catchCalls[0].args).toBe(0);
    });

    it('should pass the receiver an arrow in a derived constructor sets', () => {
        const { catchCalls } = runInstrumented(
            'class A {} class B extends A { constructor() { const init = () => { super(); throw new Error("boom"); }; init(); } }',
            'try { new B(); } catch {}',
        );

        expect(catchCalls).toHaveLength(1);
        expect((catchCalls[0].self as object).constructor.name).toBe('B');
    });

    it('should report the frame when no probe is active', () => {
        const { catchCalls, throwCalls } = runInstrumented(
            'function f() { throw new Error("boom"); }',
            'try { f(); } catch {}',
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0].handle).toBeUndefined();
        expect(throwCalls).toHaveLength(0);
    });

    it('should pass no handle when the SDK does not define $dd', () => {
        const { catchCalls } = runInstrumented(
            'function f() { throw new Error("boom"); }',
            'try { f(); } catch {}',
            { defineProbesHook: false },
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0].handle).toBeUndefined();
    });

    it('should pass the invocation handle instead of calling $ddt when a probe is active', () => {
        const { catchCalls, throwCalls, handle } = runInstrumented(
            'function f() { throw new Error("boom"); }',
            'try { f(); } catch {}',
            { hasProbe: true },
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0].handle).toBe(handle);
        expect(throwCalls).toHaveLength(0);
    });

    it('should capture a parameter named e rather than the exception', () => {
        const { catchCalls, output, handle } = runInstrumented(
            'function onClick(e) { throw new Error("boom"); }',
            'try { onClick(42); } catch (error) { out.error = error; }',
            { hasProbe: true },
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0].args).toEqual({ e: 42 });
        expect(catchCalls[0].error).toBe(output.error);
        expect(catchCalls[0].handle).toBe(handle);
    });

    it('should report rejections of async functions', async () => {
        const { catchCalls, output } = runInstrumented(
            'async function f(id) { await null; throw new Error("boom " + id); }',
            'out.promise = f(7).catch((error) => error);',
        );

        const error = await (output.promise as Promise<unknown>);

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0]).toEqual(
            expect.objectContaining({
                functionId: hashFunctionId('src/utils.ts;f'),
                error,
                args: { id: 7 },
            }),
        );
    });

    it('should rethrow the exception unchanged when the SDK does not define the hook', () => {
        const { catchCalls, output } = runInstrumented(
            'function f() { throw new TypeError("boom"); }',
            'try { f(); } catch (error) { out.error = error; }',
            { defineCatchHook: false },
        );

        expect(catchCalls).toHaveLength(0);
        expect((output.error as Error).message).toBe('boom');
        expect((output.error as Error).name).toBe('TypeError');
    });

    it('should report the exception to $ddt instead when exceptionReplay is disabled', () => {
        const { catchCalls, throwCalls, output } = runInstrumented(
            'function f() { throw new Error("boom"); }',
            'try { f(); } catch (error) { out.error = error; }',
            { exceptionReplay: false, hasProbe: true },
        );

        expect(catchCalls).toHaveLength(0);
        expect(throwCalls).toEqual([output.error]);
    });

    it('should preserve the original error when a non-SDK truthy globalThis.$dc object is present', () => {
        for (const supportsOptionalChaining of [true, false]) {
            const { code } = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a) { throw new Error("original:" + a); }',
                supportsOptionalChaining,
            });
            const output: Record<string, unknown> = {};
            const sandbox: Record<string, unknown> = { out: output, $dc: {} };
            sandbox.globalThis = sandbox;
            runInNewContext(
                `${code}\ntry { f(42); } catch (error) { out.error = error; }`,
                sandbox,
            );
            expect((output.error as Error).name).toBe('Error');
            expect((output.error as Error).message).toBe('original:42');
        }
    });

    it('should work with ES2015 fallback even when $dc is shadowed locally', () => {
        const { catchCalls, output } = runInstrumented(
            'function f(a) { const $dc = 123; throw new Error("boom " + a + $dc); }',
            'try { f(1); } catch (error) { out.error = error; }',
            { supportsOptionalChaining: false },
        );

        expect(catchCalls).toHaveLength(1);
        expect(catchCalls[0]).toEqual(
            expect.objectContaining({
                functionId: hashFunctionId('src/utils.ts;f'),
                error: output.error,
                args: { a: 1 },
            }),
        );
    });
});

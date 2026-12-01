// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type * as t from '@babel/types';
import type MagicStringType from 'magic-string';

import { AWAIT_TEMP_VAR, CONTEXT_VAR, ERROR_VAR, RUNTIME_ALIAS, TOKEN_VAR } from './constants';

type BabelTypesModule = typeof import('@babel/types');

export type Owner = { kind: 'component' | 'class' | 'hook'; id: string };

export type InstrumentOptions = { asyncContext: boolean };

const QUERY_HOOKS = new Set([
    'useQuery',
    'useSuspenseQuery',
    'useInfiniteQuery',
    'useSuspenseInfiniteQuery',
    'useMutation',
]);

/**
 * Adds the context prologues used for attribution (spec §3.4, M1 and M2):
 * - a component body pushes its ID while it renders: `const $dd_c = "<id>"; let $dd_p = $dd_m.r($dd_c)`;
 * - a hook body reads the component rendering it: `const $dd_c = $dd_m.h()`;
 * - every function created inside a component or hook pushes that context when it runs, so
 *   effects, handlers, timers and promise callbacks run in their component's context;
 * - async functions pop the context before each `await` and push it again on resume.
 * Bodies are wrapped in try/catch/finally: `finally` pops the context, `catch` tags the error
 * object with it.
 *
 * With `asyncContext`, async functions outside components and hooks (store actions, API helpers)
 * inherit their caller's context at entry and restore it after each `await` (spec §3.4, M5).
 * Function-valued `queryFn` / `mutationFn` options of TanStack Query hooks called in a component or
 * hook run in that component's context, even when they're module-level functions (spec §3.4, M8).
 *
 * Nodes are instrumented children first: openings are prepended and closings appended, so when
 * insertions share a position (an arrow body ending with an `await` or with another arrow), the
 * inner one ends up nested inside the outer one.
 */
export class Instrumenter {
    private readonly code: string;
    private readonly t: BabelTypesModule;
    private readonly s: MagicStringType;
    private readonly owners: Map<t.Node, Owner>;
    private readonly options: InstrumentOptions;

    constructor(
        code: string,
        types: BabelTypesModule,
        s: MagicStringType,
        owners: Map<t.Node, Owner>,
        options: InstrumentOptions,
    ) {
        this.code = code;
        this.t = types;
        this.s = s;
        this.owners = owners;
        this.options = options;
    }

    instrument(program: t.Program) {
        this.walk(program, undefined);
    }

    private walk(node: t.Node, owner: Owner | undefined) {
        const { t } = this;
        if (t.isFunction(node)) {
            const own = this.owners.get(node);
            if (own && own.kind !== 'class') {
                // Default parameter values can't see the body's `$dd_c`.
                node.params.forEach((param) => this.walk(param, owner));
                this.walk(node.body, own);
                this.instrumentOwner(node, own);
                return;
            }
            this.forEachChild(node, (child) => this.walk(child, owner));
            if (owner && this.isInstrumentable(node)) {
                this.instrumentInner(node, owner);
            } else if (
                !owner &&
                this.options.asyncContext &&
                node.async &&
                this.isInstrumentable(node)
            ) {
                this.instrumentInheriting(node);
            }
            return;
        }
        const childOwner = t.isClass(node) ? this.owners.get(node) ?? owner : owner;
        this.forEachChild(node, (child) => this.walk(child, childOwner));
        if (owner && owner.kind !== 'class' && t.isCallExpression(node)) {
            this.wrapQueryOptions(node, owner);
        }
    }

    // `useQuery(options)` becomes `useQuery($dd_m.q(options, $dd_c))`: the runtime wraps the
    // options' function values so they run in the component's context.
    private wrapQueryOptions(call: t.CallExpression, owner: Owner) {
        const { t, s } = this;
        const callee = call.callee;
        const name = t.isIdentifier(callee)
            ? callee.name
            : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
              ? callee.property.name
              : undefined;
        const options = call.arguments[0];
        if (!name || !QUERY_HOOKS.has(name) || !options || t.isSpreadElement(options)) {
            return;
        }
        const hook = owner.kind === 'hook' ? `,${JSON.stringify(owner.id)}` : '';
        const range = this.getExpressionRange(options);
        s.prependLeft(range.start, `${RUNTIME_ALIAS}.q(`);
        s.appendRight(range.end, `,${CONTEXT_VAR}${hook})`);
    }

    // Async functions outside components take the caller's context (`k()`) and push it again on
    // every resume (`j()`).
    private instrumentInheriting(fn: t.Function) {
        const push = `${RUNTIME_ALIAS}.j(${CONTEXT_VAR})`;
        this.rewriteAwaits(fn, push);
        this.wrapBody(
            fn,
            `const ${CONTEXT_VAR}=${RUNTIME_ALIAS}.k();let ${TOKEN_VAR}=${push},${AWAIT_TEMP_VAR};`,
        );
    }

    private instrumentOwner(fn: t.Function, owner: Owner) {
        if (owner.kind === 'hook') {
            this.insertAtBodyStart(fn, `const ${CONTEXT_VAR}=${RUNTIME_ALIAS}.h();`);
            return;
        }
        this.wrapBody(
            fn,
            `const ${CONTEXT_VAR}=${JSON.stringify(owner.id)};let ${TOKEN_VAR}=${RUNTIME_ALIAS}.r(${CONTEXT_VAR});`,
        );
    }

    private instrumentInner(fn: t.Function, owner: Owner) {
        const push = this.getPushExpression(owner);
        if (fn.async) {
            this.rewriteAwaits(fn, push);
            this.wrapBody(fn, `let ${TOKEN_VAR}=${push},${AWAIT_TEMP_VAR};`);
        } else {
            this.wrapBody(fn, `let ${TOKEN_VAR}=${push};`);
        }
    }

    // Class component members push the class ID; other functions push the captured `$dd_c`.
    private getPushExpression(owner: Owner) {
        if (owner.kind === 'class') {
            return `${RUNTIME_ALIAS}.i(${JSON.stringify(owner.id)})`;
        }
        if (owner.kind === 'hook') {
            return `${RUNTIME_ALIAS}.i(${CONTEXT_VAR},${JSON.stringify(owner.id)})`;
        }
        return `${RUNTIME_ALIAS}.i(${CONTEXT_VAR})`;
    }

    private isInstrumentable(fn: t.Function) {
        const { t } = this;
        if (fn.generator) {
            return false;
        }
        if ((t.isClassMethod(fn) || t.isObjectMethod(fn)) && fn.kind !== 'method') {
            return false;
        }
        if (fn.async && this.someInOwnBody(fn, (node) => t.isForOfStatement(node) && node.await)) {
            return false;
        }
        return true;
    }

    private wrapBody(fn: t.Function, declarations: string) {
        const { t, s } = this;
        const tail = `}catch(${ERROR_VAR}){${RUNTIME_ALIAS}.x(${ERROR_VAR},${TOKEN_VAR});throw ${ERROR_VAR}}finally{${RUNTIME_ALIAS}.o(${TOKEN_VAR})}`;
        if (t.isBlockStatement(fn.body)) {
            s.prependLeft(this.getBodyStart(fn.body), `${declarations}try{`);
            s.appendRight(fn.body.end! - 1, tail);
            return;
        }
        const { start, end } = this.getExpressionRange(fn.body);
        s.prependLeft(start, `{${declarations}try{return(`);
        s.appendRight(end, `)${tail}}`);
    }

    private insertAtBodyStart(fn: t.Function, code: string) {
        const { t, s } = this;
        if (t.isBlockStatement(fn.body)) {
            s.prependLeft(this.getBodyStart(fn.body), code);
        } else {
            const { start, end } = this.getExpressionRange(fn.body);
            s.prependLeft(start, `{${code}return(`);
            s.appendRight(end, ')}');
        }
    }

    private rewriteAwaits(fn: t.Function, push: string) {
        const { t, s } = this;
        const awaits: t.AwaitExpression[] = [];
        this.someInOwnBody(fn, (node) => {
            if (t.isAwaitExpression(node)) {
                awaits.push(node);
            }
            return false;
        });
        // Reversed pre-order: a nested `await` is rewritten before the one around it.
        for (const node of awaits.reverse()) {
            const argument = this.getExpressionRange(node.argument);
            s.prependLeft(argument.start, `${RUNTIME_ALIAS}.u(${TOKEN_VAR},`);
            s.appendRight(argument.end, ')');
            s.prependLeft(node.start!, `(${AWAIT_TEMP_VAR}=`);
            s.appendRight(
                Math.max(node.end!, argument.end),
                `,${TOKEN_VAR}=${push},${AWAIT_TEMP_VAR})`,
            );
        }
    }

    // After the opening brace and any directives.
    private getBodyStart(body: t.BlockStatement) {
        return body.directives.length
            ? body.directives[body.directives.length - 1].end!
            : body.start! + 1;
    }

    // Includes the parentheses around a parenthesized expression, and its leading comments, so an
    // annotation like `/* @__PURE__ */` stays right before the call it annotates.
    private getExpressionRange(node: t.Node) {
        const extra = node.extra as { parenthesized?: boolean; parenStart?: number } | undefined;
        if (extra?.parenthesized && typeof extra.parenStart === 'number') {
            return { start: extra.parenStart, end: this.code.indexOf(')', node.end!) + 1 };
        }
        const firstComment = node.leadingComments?.[0];
        const start =
            firstComment && firstComment.start! < node.start! ? firstComment.start! : node.start!;
        return { start, end: node.end! };
    }

    // Visits the function's own body, without entering nested functions.
    private someInOwnBody(fn: t.Function, predicate: (node: t.Node) => boolean): boolean {
        const { t } = this;
        const visit = (node: t.Node): boolean => {
            if (predicate(node)) {
                return true;
            }
            let found = false;
            this.forEachChild(node, (child) => {
                if (!found && !t.isFunction(child)) {
                    found = visit(child);
                }
            });
            return found;
        };
        return visit(fn.body);
    }

    private forEachChild(node: t.Node, callback: (child: t.Node) => void) {
        for (const key of this.t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            for (const item of Array.isArray(child) ? child : [child]) {
                if (
                    typeof item === 'object' &&
                    item !== null &&
                    typeof (item as t.Node).type === 'string'
                ) {
                    callback(item as t.Node);
                }
            }
        }
    }
}

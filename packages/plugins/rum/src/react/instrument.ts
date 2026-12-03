// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type * as t from '@babel/types';
import type MagicStringType from 'magic-string';

import {
    AWAIT_TEMP_VAR,
    CONTEXT_VAR,
    ERROR_VAR,
    PROLOGUE_KIND_CLASS_RENDER,
    PROLOGUE_KIND_LAYOUT_EFFECT,
    PROLOGUE_KIND_PASSIVE_EFFECT,
    RUNTIME_ALIAS,
    TOKEN_VAR,
} from './constants';

type BabelTypesModule = typeof import('@babel/types');

export type Owner = { kind: 'component' | 'class' | 'hook'; id: string };

export type InstrumentOptions = { asyncContext: boolean };

// Where a node runs: `pushes` when the innermost enclosing function pushes the owner's context
// while it runs, so a callback that runs synchronously in it needs no push of its own.
type Scope = { owner?: Owner; pushes: boolean; setters: Set<string> };

const NO_SCOPE: Scope = { pushes: false, setters: new Set() };

// Array (and Map, Set, typed array) methods that call their callback before they return.
const ARRAY_CALLBACK_METHODS = new Set([
    'every',
    'filter',
    'find',
    'findIndex',
    'findLast',
    'findLastIndex',
    'flatMap',
    'forEach',
    'map',
    'reduce',
    'reduceRight',
    'some',
    'sort',
    'toSorted',
]);
// Zustand-style store hooks and react-redux `useSelector`: selectors run during render, or in the
// store's change check, where React catches what they throw and renders again.
const STORE_HOOK_RX = /^use[A-Z0-9]\w*(Store|Selector)$|^use(Store|Selector)$/;

// Hooks whose first argument is an effect callback, timed by the runtime under its kind.
const EFFECT_HOOKS = new Map([
    ['useEffect', PROLOGUE_KIND_PASSIVE_EFFECT],
    ['useLayoutEffect', PROLOGUE_KIND_LAYOUT_EFFECT],
    ['useInsertionEffect', PROLOGUE_KIND_LAYOUT_EFFECT],
    ['useIsomorphicLayoutEffect', PROLOGUE_KIND_LAYOUT_EFFECT],
]);
// Class component methods timed by the runtime: `render` as the body, the commit-phase
// lifecycles as layout effects.
const CLASS_METHOD_KINDS = new Map([
    ['render', PROLOGUE_KIND_CLASS_RENDER],
    ['componentDidMount', PROLOGUE_KIND_LAYOUT_EFFECT],
    ['componentDidUpdate', PROLOGUE_KIND_LAYOUT_EFFECT],
]);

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
 * Callbacks that run synchronously while the context they would push is pushed stay unwrapped.
 * Effect callbacks and class `render` methods pass a kind to their prologue, so the runtime can
 * time them; an effect's cleanup is an ordinary inner function, not timed.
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

    // Callbacks that run synchronously in their owner's pushed context, marked at their call.
    private readonly syncCallbacks = new Set<t.Node>();
    // Inline effect callbacks, by prologue kind, marked at their hook call.
    private readonly effectKinds = new Map<t.Node, number>();

    instrument(program: t.Program) {
        this.walk(program, NO_SCOPE);
    }

    private walk(node: t.Node, scope: Scope) {
        const { t } = this;
        const { owner } = scope;
        if (t.isFunction(node)) {
            const own = this.owners.get(node);
            if (own && own.kind !== 'class') {
                // Default parameter values can't see the body's `$dd_c`.
                this.walkFunction(
                    node,
                    { ...scope, pushes: false },
                    {
                        owner: own,
                        // A hook body reads the component context without pushing it with the hook ID.
                        pushes: own.kind === 'component',
                        setters: own.kind === 'component' ? this.collectSetters(node) : new Set(),
                    },
                );
                this.instrumentOwner(node, own);
                return;
            }
            const isSyncCallback = this.syncCallbacks.has(node) && !node.async && !node.generator;
            if (owner && scope.pushes && isSyncCallback) {
                this.walkFunction(node, scope, scope);
                return;
            }
            const instrumented = !!owner && this.isInstrumentable(node);
            // Parameter defaults run before the body's push.
            this.walkFunction(
                node,
                { ...scope, pushes: false },
                { ...scope, pushes: instrumented },
            );
            if (instrumented) {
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
        if (owner && t.isCallExpression(node)) {
            this.markSyncCallbacks(node, scope);
            this.markEffectCallback(node);
        }
        const childScope = t.isClass(node)
            ? { owner: this.owners.get(node) ?? owner, pushes: false, setters: new Set<string>() }
            : scope;
        this.forEachChild(node, (child) => this.walk(child, childScope));
        if (owner && owner.kind !== 'class' && t.isCallExpression(node)) {
            this.wrapQueryOptions(node, owner);
        }
    }

    private walkFunction(fn: t.Function, paramScope: Scope, bodyScope: Scope) {
        for (const key of this.t.VISITOR_KEYS[fn.type] ?? []) {
            const child = (fn as unknown as Record<string, unknown>)[key];
            const childScope = key === 'body' ? bodyScope : paramScope;
            for (const item of Array.isArray(child) ? child : [child]) {
                if (typeof item === 'object' && item !== null && typeof item.type === 'string') {
                    this.walk(item as t.Node, childScope);
                }
            }
        }
    }

    // Run before their call returns or while their component renders: array callbacks, `useMemo`
    // factories, state initialisers and reducers, functional updates of the component's own
    // setters, store selectors. Skipped only where the enclosing function pushes (see `walk`).
    private markSyncCallbacks(call: t.CallExpression, scope: Scope) {
        const { t } = this;
        const { callee } = call;
        const args = call.arguments;
        const name = this.getCalleeName(callee);
        const mark = (...indices: number[]) => {
            for (const index of indices) {
                const arg = args[index];
                if (arg && (t.isArrowFunctionExpression(arg) || t.isFunctionExpression(arg))) {
                    this.syncCallbacks.add(arg);
                }
            }
        };
        if (!name) {
            return;
        }
        if (t.isMemberExpression(callee) && ARRAY_CALLBACK_METHODS.has(name)) {
            mark(0);
        } else if (
            name === 'from' &&
            t.isMemberExpression(callee) &&
            t.isIdentifier(callee.object, { name: 'Array' })
        ) {
            mark(1);
        } else if (name === 'useMemo' || name === 'useState') {
            mark(0);
        } else if (name === 'useReducer') {
            mark(0, 2);
        } else if (STORE_HOOK_RX.test(name)) {
            mark(...args.map((_arg, index) => index));
        } else if (t.isIdentifier(callee) && scope.setters.has(callee.name)) {
            mark(0);
        }
    }

    private markEffectCallback(call: t.CallExpression) {
        const { t } = this;
        const name = this.getCalleeName(call.callee);
        const kind = name ? EFFECT_HOOKS.get(name) : undefined;
        const callback = call.arguments[0];
        if (
            kind &&
            callback &&
            (t.isArrowFunctionExpression(callback) || t.isFunctionExpression(callback))
        ) {
            this.effectKinds.set(callback, kind);
        }
    }

    private getClassMethodKind(fn: t.Function, owner: Owner) {
        const { t } = this;
        if (owner.kind !== 'class' || !t.isClassMethod(fn) || fn.static || fn.computed) {
            return undefined;
        }
        return t.isIdentifier(fn.key) ? CLASS_METHOD_KINDS.get(fn.key.name) : undefined;
    }

    // `const [value, setValue] = useState()` and `useReducer()` setters declared in the
    // component's own body, minus names bound more than once in it, which could be shadowed.
    private collectSetters(fn: t.Function): Set<string> {
        const { t } = this;
        const setters = new Set<string>();
        const bindings = new Map<string, number>();
        const countBinding = (id: t.Node | null | undefined) => {
            if (t.isIdentifier(id)) {
                bindings.set(id.name, (bindings.get(id.name) ?? 0) + 1);
            }
        };
        const visit = (node: t.Node, isOwnBody: boolean) => {
            if (t.isFunction(node)) {
                node.params.forEach((param) => this.forEachPatternName(param, countBinding));
                if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) {
                    countBinding(node.id);
                }
            }
            if (t.isVariableDeclarator(node)) {
                this.forEachPatternName(node.id, countBinding);
                const init = node.init;
                const hook = init && t.isCallExpression(init) && this.getCalleeName(init.callee);
                if (
                    isOwnBody &&
                    (hook === 'useState' || hook === 'useReducer') &&
                    t.isArrayPattern(node.id) &&
                    t.isIdentifier(node.id.elements[1])
                ) {
                    setters.add(node.id.elements[1].name);
                }
            }
            this.forEachChild(node, (child) => visit(child, isOwnBody && !t.isFunction(child)));
        };
        visit(fn.body, true);
        return new Set([...setters].filter((name) => bindings.get(name) === 1));
    }

    private forEachPatternName(pattern: t.Node, callback: (id: t.Identifier) => void) {
        const { t } = this;
        if (t.isIdentifier(pattern)) {
            callback(pattern);
        } else if (t.isArrayPattern(pattern)) {
            pattern.elements.forEach(
                (element) => element && this.forEachPatternName(element, callback),
            );
        } else if (t.isObjectPattern(pattern)) {
            pattern.properties.forEach((property) =>
                this.forEachPatternName(
                    t.isRestElement(property) ? property : property.value,
                    callback,
                ),
            );
        } else if (t.isRestElement(pattern)) {
            this.forEachPatternName(pattern.argument, callback);
        } else if (t.isAssignmentPattern(pattern)) {
            this.forEachPatternName(pattern.left, callback);
        }
    }

    private getCalleeName(callee: t.Node): string | undefined {
        const { t } = this;
        if (t.isIdentifier(callee)) {
            return callee.name;
        }
        if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property)) {
            return callee.property.name;
        }
        // `(0, _react.useState)(...)`, as emitted by some CJS interop transforms.
        if (t.isSequenceExpression(callee)) {
            return this.getCalleeName(callee.expressions[callee.expressions.length - 1]);
        }
        return undefined;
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
        const kind = this.effectKinds.get(fn) ?? this.getClassMethodKind(fn, owner);
        const push = this.getPushExpression(owner, kind);
        if (fn.async) {
            // Resuming after an `await` isn't a new run: only the first push carries the kind.
            this.rewriteAwaits(fn, this.getPushExpression(owner));
            this.wrapBody(fn, `let ${TOKEN_VAR}=${push},${AWAIT_TEMP_VAR};`);
        } else {
            this.wrapBody(fn, `let ${TOKEN_VAR}=${push};`);
        }
    }

    // Class component members push the class ID; other functions push the captured `$dd_c`.
    // Components pass 0 as the hook ID before a kind.
    private getPushExpression(owner: Owner, kind?: number) {
        const context = owner.kind === 'class' ? JSON.stringify(owner.id) : CONTEXT_VAR;
        const hookId = owner.kind === 'hook' ? JSON.stringify(owner.id) : undefined;
        const args = kind ? [context, hookId ?? '0', kind] : hookId ? [context, hookId] : [context];
        return `${RUNTIME_ALIAS}.i(${args.join(',')})`;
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

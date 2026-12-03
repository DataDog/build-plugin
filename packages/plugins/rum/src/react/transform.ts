// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.
import type * as t from '@babel/types';
import type MagicStringType from 'magic-string';
import type { SourceMap } from 'magic-string';
import path from 'path';

import {
    REACT_MODULE_RUNTIME_VERSION,
    REACT_RUNTIME_GLOBAL,
    RUNTIME_ALIAS,
    RUNTIME_MODULE_ID,
    STAMP_FLAG_LIBRARY,
} from './constants';
import { computeSymbolId, getSymbolKey } from './ids';
import { Instrumenter } from './instrument';
import { ROUTER_FACTORY_RX, ROUTES_QUICK_CHECK_RX, RouteDetector } from './routes';
import type { ModuleRoute } from './routes';
import type {
    CatalogueComponent,
    CatalogueSymbol,
    ComponentKind,
    ModuleEntries,
    SourcePosition,
    SourceRange,
} from './types';

type BabelTypesModule = typeof import('@babel/types');
type ParseFn = (code: string, options: Record<string, unknown>) => t.File;
type MagicStringConstructor = typeof MagicStringType;

let runtime:
    | { parse: ParseFn; types: BabelTypesModule; MagicString: MagicStringConstructor }
    | undefined;

// Babel and magic-string are optional peer dependencies, loaded only when the plugin runs.
const getRuntime = () => {
    if (!runtime) {
        /* eslint-disable global-require, @typescript-eslint/no-var-requires */
        const magicString = require('magic-string');
        runtime = {
            parse: require('@babel/parser').parse,
            types: require('@babel/types'),
            MagicString: magicString.default ?? magicString,
        };
        /* eslint-enable global-require, @typescript-eslint/no-var-requires */
    }
    return runtime;
};

export type PositionMapper = (line: number, column: number) => SourcePosition | undefined;

export type TransformInput = {
    code: string;
    // Path relative to the repository root, as in Live Debugger function IDs.
    modulePath: string;
    absolutePath: string;
    namespace: string;
    toOriginalPosition?: PositionMapper;
    // Context prologues for attribution. Stamps are always added.
    instrument?: boolean;
    // Async functions outside components inherit their caller's context (opt-in).
    asyncContext?: boolean;
    // Package name when the module belongs to another package than the app's.
    library?: string;
};

export type TransformOutput = {
    // The input code when only routes were found.
    code: string;
    map: SourceMap;
    entries: ModuleEntries;
    routes: ModuleRoute[];
};

type Site =
    | { kind: 'wrap'; start: number; end: number; id: string; flags: number }
    | { kind: 'append'; at: number; code: string }
    | { kind: 'insert'; at: number; code: string };

const WRAPPER_CALLEES: Record<string, ComponentKind> = { memo: 'memo', forwardRef: 'forwardRef' };
const COMPONENT_SUPERCLASSES = new Set(['Component', 'PureComponent']);
const JSX_RUNTIME_SOURCES = new Set(['react/jsx-runtime', 'react/jsx-dev-runtime']);
const JSX_CALLEE_RX = /^_?(jsxs?|jsxDEV)(\$\d+)?$/;
const HOOK_NAME_RX = /^use[A-Z0-9]/;
const PASCAL_CASE_RX = /^[A-Z][A-Za-z0-9_$]*$/;
const QUICK_CHECK_RX = /jsx|createElement|\buse[A-Z]|createContext/;
const ASYNC_RX = /\basync\b/;
// Stands in for `$dd_rc` when the runtime snippet didn't run, or when the page's runtime is older.
const NOOP_RUNTIME =
    '{s:function(t){return t},r:function(){return 0},i:function(){return 0},h:function(){},o:function(){},u:function(k,v){return v},x:function(){},k:function(){},j:function(){return 0},q:function(o){return o}}';
const PAGE_RUNTIME = `globalThis.${REACT_RUNTIME_GLOBAL}`;
const RUNTIME_OR_NOOP = `${PAGE_RUNTIME}&&${PAGE_RUNTIME}.v>=${REACT_MODULE_RUNTIME_VERSION}?${PAGE_RUNTIME}:${NOOP_RUNTIME}`;

// The module instrumented ES modules import their alias from, evaluated before the first of them
// and after the runtime snippet, which tops every chunk that loads with the page.
export const getRuntimeModuleCode = () => `export default ${RUNTIME_OR_NOOP};\n`;

/**
 * Find the components, custom hooks and contexts of a module, stamp each with its stable ID, and
 * return their catalogue entries. Runs after JSX and TypeScript compilation, so components are
 * recognised by their compiled `jsx()` / `createElement()` calls as well as by JSX nodes.
 */
export function transformModule(input: TransformInput): TransformOutput | undefined {
    const asyncContext = input.asyncContext === true && input.instrument !== false;
    if (
        !QUICK_CHECK_RX.test(input.code) &&
        !ROUTER_FACTORY_RX.test(input.code) &&
        !(asyncContext && ASYNC_RX.test(input.code))
    ) {
        return undefined;
    }

    const { parse, types, MagicString } = getRuntime();
    const ast = parse(input.code, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy'],
    });

    const detector = new Detector(input, types);
    detector.visit(ast.program, []);
    detector.finish();
    const routes = ROUTES_QUICK_CHECK_RX.test(input.code)
        ? detectRoutes(ast.program, types, detector)
        : [];

    const s = new MagicString(input.code);
    if (input.instrument !== false) {
        new Instrumenter(input.code, types, s, detector.owners, { asyncContext }).instrument(
            ast.program,
        );
    }
    // Modules with no component, hook or context, and nothing to instrument (with asyncContext,
    // modules with async functions are instrumented even without components).
    if (detector.sites.length === 0 && !s.hasChanged()) {
        return routes.length
            ? {
                  code: input.code,
                  map: s.generateMap({ source: input.absolutePath }),
                  entries: detector.entries,
                  routes,
              }
            : undefined;
    }

    const prologueAt = ast.program.directives.length
        ? ast.program.directives[ast.program.directives.length - 1].end!
        : 0;
    // CommonJS modules can't import, so they keep their own fallback.
    const alias =
        ast.program.sourceType === 'module'
            ? `import ${RUNTIME_ALIAS} from ${JSON.stringify(RUNTIME_MODULE_ID)};`
            : `var ${RUNTIME_ALIAS}=${RUNTIME_OR_NOOP};`;
    s.prependLeft(prologueAt, `${prologueAt ? '\n' : ''}${alias}\n`);
    for (const site of detector.sites) {
        if (site.kind === 'wrap') {
            s.prependLeft(site.start, `${RUNTIME_ALIAS}.s(`);
            s.appendRight(
                site.end,
                `, ${JSON.stringify(site.id)}${site.flags ? `, ${site.flags}` : ''})`,
            );
        } else if (site.kind === 'append') {
            s.appendRight(site.at, site.code);
        } else {
            s.appendLeft(site.at, site.code);
        }
    }

    return {
        code: s.toString(),
        map: s.generateMap({ hires: true, source: input.absolutePath, includeContent: true }),
        entries: detector.entries,
        routes,
    };
}

function detectRoutes(program: t.Program, types: BabelTypesModule, detector: Detector) {
    const componentIds = new Map<string, string>();
    for (const component of detector.entries.components) {
        if (!componentIds.has(component.name)) {
            componentIds.set(component.name, component.id);
        }
    }
    return new RouteDetector(types, componentIds, detector.jsxCallees).detect(program);
}

type Candidate = {
    name: string;
    // Reserved when the candidate is seen, so IDs don't depend on which candidates get stamped.
    qualifiedName: string;
    inferredName: boolean;
    kind: ComponentKind;
    exportName: string | null;
    // How to attach the stamp.
    placement:
        | { kind: 'wrap'; node: t.Node }
        | { kind: 'after'; statement: t.Node; reference: string }
        | { kind: 'name-default'; statement: t.Node; nameAt: number; reference: string };
};

class Detector {
    readonly sites: Site[] = [];
    readonly entries: ModuleEntries = { components: [], hooks: [], contexts: [] };
    // Components and hooks by node, for the instrumentation pass.
    readonly owners = new Map<t.Node, { kind: 'component' | 'class' | 'hook'; id: string }>();

    readonly jsxCallees = new Set<string>(['createElement']);
    private readonly containers: (string | undefined)[] = [];
    private readonly usedNames = new Map<string, number>();
    private anonymousDefaultCount = 0;
    // PascalCase functions that neither return JSX nor call hooks. They are components if the
    // module renders them, e.g. a component that only throws.
    private readonly deferred: { candidate: Candidate; node: t.Function }[] = [];
    private readonly renderedNames = new Set<string>();

    private readonly input: TransformInput;
    private readonly t: BabelTypesModule;

    constructor(input: TransformInput, types: BabelTypesModule) {
        this.input = input;
        this.t = types;
    }

    finish() {
        for (const { candidate, node } of this.deferred) {
            if (this.renderedNames.has(candidate.name)) {
                this.addComponent(candidate, node, { hooks: [], renders: [], contexts: [] });
            }
        }
    }

    visit(node: t.Node, ancestors: t.Node[]): void {
        const { t } = this;
        if (t.isImportDeclaration(node) && JSX_RUNTIME_SOURCES.has(node.source.value)) {
            for (const specifier of node.specifiers) {
                this.jsxCallees.add(specifier.local.name);
            }
        }

        let containerName: string | undefined;
        let isContainer = false;

        if (t.isFunction(node)) {
            isContainer = true;
            containerName = this.visitFunction(node, ancestors);
        } else if (t.isClass(node)) {
            isContainer = true;
            containerName = this.visitClass(node, ancestors);
        } else if (t.isCallExpression(node)) {
            this.visitCall(node, ancestors);
        }

        if (isContainer) {
            this.containers.push(containerName ?? this.containers[this.containers.length - 1]);
        }
        const childAncestors = [...ancestors, node];
        for (const key of t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            if (Array.isArray(child)) {
                for (const item of child) {
                    if (isNode(item)) {
                        this.visit(item, childAncestors);
                    }
                }
            } else if (isNode(child)) {
                this.visit(child, childAncestors);
            }
        }
        if (isContainer) {
            this.containers.pop();
        }
    }

    private visitFunction(node: t.Function, ancestors: t.Node[]): string | undefined {
        const candidate = this.getFunctionCandidate(node, ancestors);
        if (!candidate || node.generator || node.async) {
            return candidate?.name;
        }

        const facts = this.analyzeBody(node);
        facts.renders.forEach((name) => this.renderedNames.add(name));
        if (PASCAL_CASE_RX.test(candidate.name) && (facts.returnsJsx || facts.hooks.length > 0)) {
            this.addComponent(candidate, node, facts);
        } else if (PASCAL_CASE_RX.test(candidate.name)) {
            this.deferred.push({ candidate, node });
        } else if (HOOK_NAME_RX.test(candidate.name) && candidate.kind === 'function') {
            this.addSymbol('hooks', candidate, node);
        }
        return candidate.name;
    }

    private visitClass(node: t.Class, ancestors: t.Node[]): string | undefined {
        const { t } = this;
        const parent = ancestors[ancestors.length - 1];
        let name = node.id?.name;
        let inferredName = false;
        if (!name && t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) {
            name = parent.id.name;
        }
        if (!name && t.isExportDefaultDeclaration(parent)) {
            name = this.getInferredName();
            inferredName = true;
        }
        if (!name || !this.isComponentClass(node)) {
            return name;
        }

        let placement: Candidate['placement'];
        if (t.isClassDeclaration(node) && node.id) {
            placement = {
                kind: 'after',
                statement: this.getStatement(node, parent),
                reference: node.id.name,
            };
        } else if (t.isClassDeclaration(node) && t.isExportDefaultDeclaration(parent)) {
            const reference = this.nextAnonymousReference();
            placement = {
                kind: 'name-default',
                statement: parent,
                nameAt: node.start! + 'class'.length,
                reference,
            };
        } else {
            placement = { kind: 'wrap', node };
        }

        const facts = this.analyzeBody(node);
        facts.renders.forEach((rendered) => this.renderedNames.add(rendered));
        this.addComponent(
            {
                name,
                qualifiedName: this.qualify(name),
                inferredName,
                kind: 'class',
                exportName: this.getExportName(node, ancestors),
                placement,
            },
            node,
            facts,
        );
        return name;
    }

    private visitCall(node: t.CallExpression, ancestors: t.Node[]) {
        const { t } = this;
        const parent = ancestors[ancestors.length - 1];
        if (!this.isCallTo(node.callee, 'createContext')) {
            return;
        }
        if (!t.isVariableDeclarator(parent) || !t.isIdentifier(parent.id)) {
            return;
        }
        this.addSymbol(
            'contexts',
            {
                name: parent.id.name,
                qualifiedName: this.qualify(parent.id.name),
                inferredName: false,
                kind: 'function',
                exportName: null,
                placement: { kind: 'wrap', node },
            },
            node,
        );
    }

    private getFunctionCandidate(node: t.Function, ancestors: t.Node[]): Candidate | undefined {
        const { t } = this;
        const parent = ancestors[ancestors.length - 1];

        if (t.isFunctionDeclaration(node)) {
            if (node.id) {
                return {
                    name: node.id.name,
                    qualifiedName: this.qualify(node.id.name),
                    inferredName: false,
                    kind: 'function',
                    exportName: this.getExportName(node, ancestors),
                    placement: {
                        kind: 'after',
                        statement: this.getStatement(node, parent),
                        reference: node.id.name,
                    },
                };
            }
            if (t.isExportDefaultDeclaration(parent)) {
                const inferred = this.getInferredName();
                return {
                    name: inferred,
                    qualifiedName: this.qualify(inferred),
                    inferredName: true,
                    kind: 'function',
                    exportName: 'default',
                    placement: {
                        kind: 'name-default',
                        statement: parent,
                        nameAt: node.start! + 'function'.length,
                        reference: this.nextAnonymousReference(),
                    },
                };
            }
            return undefined;
        }

        if (!t.isFunctionExpression(node) && !t.isArrowFunctionExpression(node)) {
            return undefined;
        }

        // Climb through `memo(...)` / `forwardRef(...)` wrappers to the name the result is bound to.
        let kind: ComponentKind = 'function';
        let current: t.Node = node;
        let index = ancestors.length - 1;
        let holder = ancestors[index];
        while (t.isCallExpression(holder) && holder.arguments[0] === current) {
            const wrapperKind = this.getWrapperKind(holder.callee);
            if (!wrapperKind) {
                break;
            }
            if (kind === 'function') {
                kind = wrapperKind;
            }
            current = holder;
            index -= 1;
            holder = ancestors[index];
        }

        const ownName = t.isFunctionExpression(node) && node.id ? node.id.name : undefined;
        let name: string | undefined;
        let inferredName = false;
        let exportName: string | null = null;
        if (
            t.isVariableDeclarator(holder) &&
            holder.init === current &&
            t.isIdentifier(holder.id)
        ) {
            name = holder.id.name;
            exportName = t.isExportNamedDeclaration(ancestors[index - 2]) ? name : null;
        } else if (
            t.isAssignmentExpression(holder) &&
            holder.right === current &&
            t.isIdentifier(holder.left)
        ) {
            name = holder.left.name;
        } else if (t.isExportDefaultDeclaration(holder)) {
            name = ownName ?? this.getInferredName();
            inferredName = !ownName;
            exportName = 'default';
        } else if (ownName) {
            name = ownName;
        }

        if (!name) {
            return undefined;
        }
        return {
            name,
            qualifiedName: this.qualify(name),
            inferredName,
            kind,
            exportName,
            placement: { kind: 'wrap', node },
        };
    }

    private analyzeBody(node: t.Function | t.Class) {
        const { t } = this;
        const facts = {
            returnsJsx: false,
            hooks: [] as string[],
            renders: [] as string[],
            contexts: [] as string[],
        };
        const visitOwn = (current: t.Node, isRoot: boolean) => {
            if (!isRoot && (t.isFunction(current) || t.isClass(current))) {
                // A class component's render method is part of the component body.
                const isRenderMethod =
                    t.isClassMethod(current) && t.isIdentifier(current.key, { name: 'render' });
                if (!isRenderMethod) {
                    return;
                }
            }
            if (
                t.isReturnStatement(current) &&
                current.argument &&
                this.containsJsx(current.argument)
            ) {
                facts.returnsJsx = true;
            }
            if (t.isCallExpression(current)) {
                const calleeName = this.getCalleeName(current.callee);
                if (calleeName && HOOK_NAME_RX.test(calleeName)) {
                    facts.hooks.push(calleeName);
                    if (calleeName === 'useContext' && t.isIdentifier(current.arguments[0])) {
                        facts.contexts.push(current.arguments[0].name);
                    }
                }
                if (this.isJsxCall(current)) {
                    const rendered = current.arguments[0];
                    if (t.isIdentifier(rendered) && PASCAL_CASE_RX.test(rendered.name)) {
                        facts.renders.push(rendered.name);
                    } else if (
                        t.isMemberExpression(rendered) &&
                        t.isIdentifier(rendered.property)
                    ) {
                        facts.renders.push(this.input.code.slice(rendered.start!, rendered.end!));
                    }
                }
            }
            if (
                t.isJSXOpeningElement(current) &&
                t.isJSXIdentifier(current.name) &&
                PASCAL_CASE_RX.test(current.name.name)
            ) {
                facts.renders.push(current.name.name);
            }
            for (const key of t.VISITOR_KEYS[current.type] ?? []) {
                const child = (current as unknown as Record<string, unknown>)[key];
                for (const item of Array.isArray(child) ? child : [child]) {
                    if (isNode(item)) {
                        visitOwn(item, false);
                    }
                }
            }
        };

        if (
            t.isArrowFunctionExpression(node) &&
            !t.isBlockStatement(node.body) &&
            this.containsJsx(node.body)
        ) {
            facts.returnsJsx = true;
        }
        visitOwn(node, true);
        facts.hooks = [...new Set(facts.hooks)];
        facts.renders = [...new Set(facts.renders)];
        facts.contexts = [...new Set(facts.contexts)];
        return facts;
    }

    private containsJsx(node: t.Node): boolean {
        const { t } = this;
        if (t.isNullLiteral(node) || t.isJSXElement(node) || t.isJSXFragment(node)) {
            return true;
        }
        if (t.isFunction(node)) {
            return false;
        }
        if (t.isCallExpression(node) && this.isJsxCall(node)) {
            return true;
        }
        for (const key of t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            for (const item of Array.isArray(child) ? child : [child]) {
                if (isNode(item) && this.containsJsx(item)) {
                    return true;
                }
            }
        }
        return false;
    }

    private isJsxCall(node: t.CallExpression) {
        const name = this.getCalleeName(node.callee);
        return !!name && (this.jsxCallees.has(name) || JSX_CALLEE_RX.test(name));
    }

    private isCallTo(callee: t.Node, name: string) {
        return this.getCalleeName(callee) === name;
    }

    private getCalleeName(callee: t.Node): string | undefined {
        const { t } = this;
        if (t.isIdentifier(callee)) {
            return callee.name;
        }
        if (t.isMemberExpression(callee) && t.isIdentifier(callee.property) && !callee.computed) {
            return callee.property.name;
        }
        // `(0, _react.useState)(...)`, as emitted by some CJS interop transforms.
        if (t.isSequenceExpression(callee)) {
            return this.getCalleeName(callee.expressions[callee.expressions.length - 1]);
        }
        return undefined;
    }

    private getWrapperKind(callee: t.Node): ComponentKind | undefined {
        const name = this.getCalleeName(callee);
        return name ? WRAPPER_CALLEES[name] : undefined;
    }

    private isComponentClass(node: t.Class) {
        const { t } = this;
        const superName = node.superClass ? this.getCalleeName(node.superClass) : undefined;
        if (!superName || !COMPONENT_SUPERCLASSES.has(superName)) {
            return false;
        }
        return node.body.body.some(
            (member) =>
                (t.isClassMethod(member) || t.isClassProperty(member)) &&
                t.isIdentifier(member.key, { name: 'render' }),
        );
    }

    // The statement to append a stamp after: the declaration itself, or the export wrapping it.
    private getStatement(node: t.Node, parent: t.Node) {
        const { t } = this;
        return t.isExportNamedDeclaration(parent) || t.isExportDefaultDeclaration(parent)
            ? parent
            : node;
    }

    private getExportName(node: t.Node, ancestors: t.Node[]): string | null {
        const { t } = this;
        const parent = ancestors[ancestors.length - 1];
        if (t.isExportDefaultDeclaration(parent)) {
            return 'default';
        }
        if (
            t.isExportNamedDeclaration(parent) &&
            (t.isFunctionDeclaration(node) || t.isClassDeclaration(node))
        ) {
            return node.id?.name ?? null;
        }
        return null;
    }

    private getInferredName() {
        const base = path.basename(this.input.absolutePath).replace(/\.[^.]+$/, '');
        const name = base === 'index' ? path.basename(path.dirname(this.input.absolutePath)) : base;
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    private nextAnonymousReference() {
        const reference = `$dd_anonymous${this.anonymousDefaultCount}`;
        this.anonymousDefaultCount += 1;
        return reference;
    }

    private qualify(name: string) {
        const container = this.containers[this.containers.length - 1];
        const qualified = container ? `${container}/${name}` : name;
        const count = this.usedNames.get(qualified) ?? 0;
        this.usedNames.set(qualified, count + 1);
        return count === 0 ? qualified : `${qualified}#${count}`;
    }

    private addComponent(
        candidate: Candidate,
        node: t.Node,
        facts: { hooks: string[]; renders: string[]; contexts: string[] },
    ) {
        const id = this.place(candidate, this.input.library ? STAMP_FLAG_LIBRARY : 0);
        this.owners.set(node, { kind: candidate.kind === 'class' ? 'class' : 'component', id });
        const component: CatalogueComponent = {
            id,
            name: candidate.name,
            inferred_name: candidate.inferredName,
            kind: candidate.kind,
            file: this.input.modulePath,
            loc: this.getRange(node),
            export: candidate.exportName,
            hooks: facts.hooks,
            renders: facts.renders,
            contexts: facts.contexts,
            ...(this.input.library && { library: this.input.library }),
        };
        this.entries.components.push(component);
    }

    private addSymbol(kind: 'hooks' | 'contexts', candidate: Candidate, node: t.Node) {
        const id = this.place(candidate, 0);
        if (kind === 'hooks') {
            this.owners.set(node, { kind: 'hook', id });
        }
        const symbol: CatalogueSymbol = {
            id,
            name: candidate.name,
            file: this.input.modulePath,
            loc: this.getRange(node),
            ...(this.input.library && { library: this.input.library }),
        };
        this.entries[kind].push(symbol);
    }

    // Record where the stamp goes and return the symbol's ID.
    private place(candidate: Candidate, flags: number): string {
        const id = computeSymbolId(
            this.input.namespace,
            getSymbolKey(this.input.modulePath, candidate.qualifiedName),
        );
        const { placement } = candidate;
        const stampArgs = `${JSON.stringify(id)}${flags ? `, ${flags}` : ''}`;
        if (placement.kind === 'wrap') {
            this.sites.push({
                kind: 'wrap',
                start: placement.node.start!,
                end: placement.node.end!,
                id,
                flags,
            });
        } else if (placement.kind === 'after') {
            this.sites.push({
                kind: 'append',
                at: placement.statement.end!,
                code: `\n${RUNTIME_ALIAS}.s(${placement.reference}, ${stampArgs});`,
            });
        } else {
            this.sites.push({
                kind: 'insert',
                at: placement.nameAt,
                code: ` ${placement.reference}`,
            });
            this.sites.push({
                kind: 'append',
                at: placement.statement.end!,
                code: `\n${RUNTIME_ALIAS}.s(${placement.reference}, ${stampArgs});`,
            });
        }
        return id;
    }

    private getRange(node: t.Node): SourceRange | null {
        if (!node.loc) {
            return null;
        }
        const map =
            this.input.toOriginalPosition ??
            ((line: number, column: number): SourcePosition => [line, column]);
        const start = map(node.loc.start.line, node.loc.start.column);
        const end = map(node.loc.end.line, node.loc.end.column);
        return start && end ? [start, end] : null;
    }
}

function isNode(value: unknown): value is t.Node {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { type?: unknown }).type === 'string'
    );
}

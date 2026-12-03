// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type * as t from '@babel/types';

type BabelTypesModule = typeof import('@babel/types');

// A component a route renders, as the module that declares the route references it: by ID when
// the module declares it, else by import, resolved once every module is transformed.
export type RouteComponentRef = { id: string } | { source: string; imported: string };

export type ModuleRoute = {
    // The route's own path as written; undefined for index and pathless layout routes.
    path?: string;
    index?: true;
    // A path that isn't a string literal: the route and its children are left out.
    dynamicPath?: true;
    // Candidates for the component the route renders, outermost first: the first one in the
    // catalogue wins, so `<Suspense><Page /></Suspense>` resolves to `Page`.
    components: RouteComponentRef[];
    lazy?: true;
    children: ModuleRoute[];
    // `children` that can't be read statically (an imported array): the route isn't a leaf.
    opaqueChildren?: true;
};

// Modules that may declare routes, checked before the route pass. Modules with `<Route>`
// elements have JSX calls, so only the factories make a module without JSX worth parsing.
export const ROUTES_QUICK_CHECK_RX =
    /create(Browser|Hash|Memory|Static)Router|createRoutesFrom|useRoutes|\bRoutes?\b/;
export const ROUTER_FACTORY_RX = /create(Browser|Hash|Memory|Static)Router|createRoutesFrom/;

// Route object factories: their first argument is an array of route objects.
const ROUTER_FACTORIES = new Set([
    'createBrowserRouter',
    'createHashRouter',
    'createMemoryRouter',
    'createStaticRouter',
    'useRoutes',
]);
// Element factories: their first argument is a tree of `<Route>` elements.
const ELEMENT_ROUTE_FACTORIES = new Set(['createRoutesFromElements', 'createRoutesFromChildren']);
const JSX_CALLEE_RX = /^_?(jsxs?|jsxDEV|createElement)(\$\d+)?$/;
// How deep `element` is searched for a component: `<Suspense><Guard><Page /></Guard></Suspense>`.
const MAX_ELEMENT_DEPTH = 4;

type Binding =
    | { kind: 'import'; source: string; imported: string }
    | { kind: 'local'; init: t.Node };

type Element = {
    // The element type's name, `Route` for `Route` and `rr.Route`.
    typeName?: string;
    typeRef?: RouteComponentRef;
    lazy?: true;
    props: Map<string, t.Node | true>;
    children: t.Node[];
};

type LoaderScope = { namespaces: Map<string, string>; named: Map<string, RouteComponentRef> };

/**
 * Finds React Router route definitions in a module, best effort: route object arrays passed to
 * `create*Router` and `useRoutes`, and `<Route>` trees in `createRoutesFromElements` or `<Routes>`.
 * Identifiers are resolved against the module's top-level bindings only.
 */
export class RouteDetector {
    private readonly t: BabelTypesModule;
    private readonly bindings = new Map<string, Binding>();
    private readonly componentIds: Map<string, string>;
    private readonly jsxCallees: Set<string>;
    private readonly routes: ModuleRoute[] = [];

    constructor(
        types: BabelTypesModule,
        componentIds: Map<string, string>,
        jsxCallees: Set<string>,
    ) {
        this.t = types;
        this.componentIds = componentIds;
        this.jsxCallees = jsxCallees;
    }

    detect(program: t.Program): ModuleRoute[] {
        this.collectBindings(program);
        this.visit(program);
        return this.routes;
    }

    private collectBindings(program: t.Program) {
        const { t } = this;
        for (const statement of program.body) {
            if (t.isImportDeclaration(statement)) {
                for (const specifier of statement.specifiers) {
                    if (t.isImportNamespaceSpecifier(specifier)) {
                        // `NS.Page` is read as an import of `Page`.
                        this.bindings.set(specifier.local.name, {
                            kind: 'import',
                            source: statement.source.value,
                            imported: '*',
                        });
                        continue;
                    }
                    const imported = t.isImportDefaultSpecifier(specifier)
                        ? 'default'
                        : t.isIdentifier(specifier.imported)
                          ? specifier.imported.name
                          : specifier.imported.value;
                    this.bindings.set(specifier.local.name, {
                        kind: 'import',
                        source: statement.source.value,
                        imported,
                    });
                }
                continue;
            }
            const declaration = t.isExportNamedDeclaration(statement)
                ? statement.declaration
                : statement;
            if (t.isVariableDeclaration(declaration)) {
                for (const declarator of declaration.declarations) {
                    if (t.isIdentifier(declarator.id) && declarator.init) {
                        this.bindings.set(declarator.id.name, {
                            kind: 'local',
                            init: declarator.init,
                        });
                    }
                }
            }
        }
    }

    private visit(node: t.Node) {
        const { t } = this;
        if (t.isCallExpression(node)) {
            const name = this.getCalleeName(node.callee);
            if (name && ROUTER_FACTORIES.has(name) && node.arguments[0]) {
                const list = this.resolve(node.arguments[0]);
                // Element trees are read where the walk meets their factory call.
                if (!this.isElementFactoryCall(list)) {
                    this.routes.push(...this.readRouteList(list));
                }
            } else if (name && ELEMENT_ROUTE_FACTORIES.has(name) && node.arguments[0]) {
                this.routes.push(...this.readRouteElements(node.arguments[0]));
                return;
            }
        }
        const element = this.readElement(node);
        if (element?.typeName === 'Routes') {
            for (const child of element.children) {
                this.routes.push(...this.readRouteElements(child));
            }
            return;
        }
        for (const key of t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            for (const item of Array.isArray(child) ? child : [child]) {
                if (isNode(item)) {
                    this.visit(item);
                }
            }
        }
    }

    private readRouteList(node: t.Node): ModuleRoute[] {
        const { t } = this;
        const list = this.resolve(node);
        if (t.isArrayExpression(list)) {
            return list.elements.flatMap((element) => {
                if (!element) {
                    return [];
                }
                if (t.isSpreadElement(element)) {
                    return this.readRouteList(element.argument);
                }
                const route = this.resolve(element);
                return t.isObjectExpression(route) ? [this.readRouteObject(route)] : [];
            });
        }
        if (this.isElementFactoryCall(list)) {
            return this.readRouteElements((list as t.CallExpression).arguments[0]);
        }
        return [];
    }

    private readRouteObject(object: t.ObjectExpression): ModuleRoute {
        const { t } = this;
        const props = new Map<string, t.Node | true>();
        for (const property of object.properties) {
            if (t.isObjectProperty(property) && !property.computed) {
                const key = t.isIdentifier(property.key)
                    ? property.key.name
                    : t.isStringLiteral(property.key)
                      ? property.key.value
                      : undefined;
                if (key) {
                    props.set(key, property.value);
                }
            } else if (t.isObjectMethod(property) && t.isIdentifier(property.key)) {
                // `lazy() { ... }`
                props.set(property.key.name, property);
            }
        }
        const children = props.get('children');
        const route = this.readRouteProps(props);
        if (children && children !== true) {
            route.children = this.readRouteList(children);
            if (!route.children.length && !this.isEmptyArray(children)) {
                route.opaqueChildren = true;
            }
        }
        return route;
    }

    private readRouteElements(node: t.Node, depth = 0): ModuleRoute[] {
        const { t } = this;
        const resolved = this.resolve(node);
        if (t.isArrayExpression(resolved)) {
            return resolved.elements.flatMap((element) =>
                element && !t.isSpreadElement(element)
                    ? this.readRouteElements(element, depth)
                    : [],
            );
        }
        const element = this.readElement(resolved);
        if (!element) {
            return [];
        }
        if (element.typeName === 'Fragment' || element.typeName === undefined) {
            return depth < MAX_ELEMENT_DEPTH
                ? element.children.flatMap((child) => this.readRouteElements(child, depth + 1))
                : [];
        }
        if (element.typeName !== 'Route') {
            return [];
        }
        const route = this.readRouteProps(element.props);
        const children = element.children.filter((child) => !this.isWhitespace(child));
        route.children = children.flatMap((child) => this.readRouteElements(child));
        if (children.length && !route.children.length) {
            route.opaqueChildren = true;
        }
        return [route];
    }

    // `path`, `index`, `Component`, `element` and `lazy`, from a route object or `<Route>` props.
    private readRouteProps(props: Map<string, t.Node | true>): ModuleRoute {
        const { t } = this;
        const route: ModuleRoute = { components: [], children: [] };
        const path = props.get('path');
        if (path !== undefined) {
            const value = path === true ? undefined : this.getStaticString(path);
            if (value === undefined) {
                route.dynamicPath = true;
            } else {
                route.path = value;
            }
        }
        const index = props.get('index');
        if (index === true || (index && t.isBooleanLiteral(index, { value: true }))) {
            route.index = true;
        }
        const component = props.get('Component');
        if (component && component !== true) {
            this.addComponent(route, this.getComponentRef(component));
        }
        const element = props.get('element');
        if (element && element !== true) {
            this.readElementComponents(route, element, 0);
        }
        const lazy = props.get('lazy');
        if (lazy && lazy !== true) {
            route.lazy = true;
            const resolved = this.resolve(lazy);
            if (t.isObjectExpression(resolved)) {
                // React Router 7 lazy objects: `lazy: { Component: async () => ... }`.
                const loader = resolved.properties.find(
                    (property) =>
                        (t.isObjectProperty(property) || t.isObjectMethod(property)) &&
                        t.isIdentifier(property.key, { name: 'Component' }),
                );
                const fn = t.isObjectProperty(loader) ? loader.value : loader;
                if (fn && t.isFunction(fn)) {
                    this.addComponent(route, { ref: this.resolveLoader(fn, 'value', '') });
                }
            } else if (t.isFunction(resolved)) {
                this.addComponent(route, {
                    ref: this.resolveLoader(resolved, 'object', 'Component'),
                });
            }
        }
        return route;
    }

    private addComponent(route: ModuleRoute, found: { ref?: RouteComponentRef; lazy?: true }) {
        if (found.ref) {
            route.components.push(found.ref);
        }
        if (found.lazy) {
            route.lazy = true;
        }
    }

    // The element's type, then the elements in its `children`, outermost first.
    private readElementComponents(route: ModuleRoute, node: t.Node, depth: number) {
        const element = this.readElement(this.resolve(node));
        if (!element || depth > MAX_ELEMENT_DEPTH) {
            return;
        }
        if (element.typeRef) {
            this.addComponent(route, { ref: element.typeRef, lazy: element.lazy });
        }
        for (const child of element.children) {
            this.readElementComponents(route, child, depth + 1);
        }
    }

    // A component reference: an identifier, `NS.Page`, or a `lazy(() => import(...))` call.
    private getComponentRef(node: t.Node): { ref?: RouteComponentRef; lazy?: true } {
        const { t } = this;
        if (t.isIdentifier(node) || t.isJSXIdentifier(node)) {
            return this.getRefByName(node.name);
        }
        if (
            (t.isMemberExpression(node) || t.isJSXMemberExpression(node)) &&
            (t.isIdentifier(node.object) || t.isJSXIdentifier(node.object)) &&
            (t.isIdentifier(node.property) || t.isJSXIdentifier(node.property)) &&
            !(t.isMemberExpression(node) && node.computed)
        ) {
            const binding = this.bindings.get(node.object.name);
            return binding?.kind === 'import' && binding.imported === '*'
                ? { ref: { source: binding.source, imported: node.property.name } }
                : {};
        }
        if (t.isCallExpression(node) && this.getCalleeName(node.callee) === 'lazy') {
            const loader = node.arguments[0];
            return loader && t.isFunction(loader)
                ? { ref: this.resolveLoader(loader, 'object', 'default'), lazy: true }
                : { lazy: true };
        }
        return {};
    }

    private getRefByName(name: string): { ref?: RouteComponentRef; lazy?: true } {
        const id = this.componentIds.get(name);
        if (id) {
            return { ref: { id } };
        }
        const binding = this.bindings.get(name);
        if (binding?.kind === 'import' && binding.imported !== '*') {
            return { ref: { source: binding.source, imported: binding.imported } };
        }
        if (binding?.kind === 'local') {
            return this.getComponentRef(binding.init);
        }
        return {};
    }

    /**
     * The component a lazy loader resolves to. In `object` mode the loader returns a module-like
     * object and `key` names its component (`Component` for React Router, `default` for
     * `React.lazy`); in `value` mode it returns the component itself.
     */
    private resolveLoader(
        fn: t.Function,
        mode: 'object' | 'value',
        key: string,
        inherited?: LoaderScope,
    ): RouteComponentRef | undefined {
        const { t } = this;
        const scope: LoaderScope = {
            namespaces: new Map(inherited?.namespaces),
            named: new Map(inherited?.named),
        };
        // `const { Page } = await import('./Page')`, `const module = await import('./Page')`.
        this.forEachOwnNode(fn.body, (node) => {
            if (t.isVariableDeclarator(node) && node.init) {
                const source = this.getImportSource(node.init);
                if (source !== undefined) {
                    this.bindPattern(node.id, source, scope);
                }
            }
        });
        for (const returned of this.getReturnedExpressions(fn)) {
            const ref = this.resolveReturned(returned, mode, key, scope);
            if (ref) {
                return ref;
            }
        }
        return undefined;
    }

    private resolveReturned(
        node: t.Node,
        mode: 'object' | 'value',
        key: string,
        scope: LoaderScope,
    ): RouteComponentRef | undefined {
        const { t } = this;
        const value = unwrap(t, node);
        const source = this.getImportSource(value);
        if (source !== undefined) {
            return mode === 'object' ? { source, imported: key } : undefined;
        }
        // `import('./Page').then((module) => ...)`.
        if (
            t.isCallExpression(value) &&
            t.isMemberExpression(value.callee) &&
            t.isIdentifier(value.callee.property, { name: 'then' })
        ) {
            const thenSource = this.getImportSource(value.callee.object);
            const callback = value.arguments[0];
            if (thenSource !== undefined && callback && t.isFunction(callback)) {
                const callbackScope: LoaderScope = {
                    namespaces: new Map(scope.namespaces),
                    named: new Map(scope.named),
                };
                if (callback.params[0]) {
                    this.bindPattern(callback.params[0], thenSource, callbackScope);
                }
                return this.resolveLoader(callback, mode, key, callbackScope);
            }
        }
        if (mode === 'object' && t.isObjectExpression(value)) {
            for (const property of value.properties) {
                if (
                    t.isObjectProperty(property) &&
                    !property.computed &&
                    t.isIdentifier(property.key, { name: key })
                ) {
                    return this.resolveValue(property.value, scope);
                }
            }
            return undefined;
        }
        return mode === 'value' ? this.resolveValue(value, scope) : undefined;
    }

    // `(await import('./Page')).Page`, `module.Page`, or a name destructured from the module.
    private resolveValue(node: t.Node, scope: LoaderScope): RouteComponentRef | undefined {
        const { t } = this;
        const value = unwrap(t, node);
        if (t.isMemberExpression(value) && !value.computed && t.isIdentifier(value.property)) {
            const object = unwrap(t, value.object);
            const source =
                this.getImportSource(object) ??
                (t.isIdentifier(object) ? scope.namespaces.get(object.name) : undefined);
            return source !== undefined ? { source, imported: value.property.name } : undefined;
        }
        if (t.isIdentifier(value)) {
            return scope.named.get(value.name) ?? this.getRefByName(value.name).ref;
        }
        return undefined;
    }

    private bindPattern(pattern: t.Node, source: string, scope: LoaderScope) {
        const { t } = this;
        if (t.isIdentifier(pattern)) {
            scope.namespaces.set(pattern.name, source);
        } else if (t.isObjectPattern(pattern)) {
            for (const property of pattern.properties) {
                if (
                    t.isObjectProperty(property) &&
                    !property.computed &&
                    t.isIdentifier(property.key)
                ) {
                    const local = t.isAssignmentPattern(property.value)
                        ? property.value.left
                        : property.value;
                    if (t.isIdentifier(local)) {
                        scope.named.set(local.name, { source, imported: property.key.name });
                    }
                }
            }
        }
    }

    private getReturnedExpressions(fn: t.Function): t.Node[] {
        const { t } = this;
        if (!t.isBlockStatement(fn.body)) {
            return [fn.body];
        }
        const returned: t.Node[] = [];
        this.forEachOwnNode(fn.body, (node) => {
            if (t.isReturnStatement(node) && node.argument) {
                returned.push(node.argument);
            }
        });
        return returned;
    }

    // `import('<literal>')`, awaited or not.
    private getImportSource(node: t.Node): string | undefined {
        const { t } = this;
        const value = unwrap(t, node);
        if (t.isCallExpression(value) && t.isImport(value.callee)) {
            const [argument] = value.arguments;
            return argument ? this.getStaticString(argument) : undefined;
        }
        return undefined;
    }

    // jsx()/jsxs()/createElement() calls and JSX nodes, as a type and its props and children.
    private readElement(node: t.Node): Element | undefined {
        const { t } = this;
        if (t.isJSXElement(node)) {
            const props = new Map<string, t.Node | true>();
            for (const attribute of node.openingElement.attributes) {
                if (t.isJSXAttribute(attribute) && t.isJSXIdentifier(attribute.name)) {
                    const value = attribute.value;
                    props.set(
                        attribute.name.name,
                        !value
                            ? true
                            : t.isJSXExpressionContainer(value)
                              ? value.expression
                              : value,
                    );
                }
            }
            const children = node.children
                .map((child) => (t.isJSXExpressionContainer(child) ? child.expression : child))
                .filter((child) => !this.isWhitespace(child));
            return { ...this.readElementType(node.openingElement.name), props, children };
        }
        if (t.isJSXFragment(node)) {
            return { props: new Map(), children: node.children };
        }
        if (!t.isCallExpression(node)) {
            return undefined;
        }
        const name = this.getCalleeName(node.callee);
        if (!name || !(this.jsxCallees.has(name) || JSX_CALLEE_RX.test(name))) {
            return undefined;
        }
        const [type, propsArg, ...rest] = node.arguments;
        if (!type) {
            return undefined;
        }
        const props = new Map<string, t.Node | true>();
        if (propsArg && t.isObjectExpression(propsArg)) {
            for (const property of propsArg.properties) {
                if (t.isObjectProperty(property) && !property.computed) {
                    const key = t.isIdentifier(property.key)
                        ? property.key.name
                        : t.isStringLiteral(property.key)
                          ? property.key.value
                          : undefined;
                    if (key) {
                        props.set(key, property.value);
                    }
                }
            }
        }
        const childrenProp = props.get('children');
        const children =
            rest.length > 0
                ? rest
                : childrenProp && childrenProp !== true
                  ? t.isArrayExpression(childrenProp)
                      ? childrenProp.elements.filter((element): element is t.Expression =>
                            t.isExpression(element),
                        )
                      : [childrenProp]
                  : [];
        props.delete('children');
        return { ...this.readElementType(type), props, children };
    }

    private readElementType(type: t.Node): Pick<Element, 'typeName' | 'typeRef' | 'lazy'> {
        const { t } = this;
        let typeName: string | undefined;
        if (t.isIdentifier(type) || t.isJSXIdentifier(type)) {
            typeName = type.name;
        } else if (
            (t.isMemberExpression(type) || t.isJSXMemberExpression(type)) &&
            (t.isIdentifier(type.property) || t.isJSXIdentifier(type.property))
        ) {
            typeName = type.property.name;
        } else if (t.isStringLiteral(type)) {
            // A host element.
            return { typeName: type.value };
        }
        if (typeName === 'Route' || typeName === 'Routes' || typeName === 'Fragment') {
            return { typeName };
        }
        const { ref, lazy } = this.getComponentRef(type);
        return { typeName, typeRef: ref, lazy };
    }

    private isElementFactoryCall(node: t.Node) {
        const { t } = this;
        const name = t.isCallExpression(node) ? this.getCalleeName(node.callee) : undefined;
        return !!name && ELEMENT_ROUTE_FACTORIES.has(name);
    }

    // Follows identifiers to their top-level `const` initializer.
    private resolve(node: t.Node, depth = 0): t.Node {
        const { t } = this;
        if (t.isIdentifier(node) && depth < 5) {
            const binding = this.bindings.get(node.name);
            if (binding?.kind === 'local') {
                return this.resolve(binding.init, depth + 1);
            }
        }
        return unwrap(t, node);
    }

    private isEmptyArray(node: t.Node) {
        const resolved = this.resolve(node);
        return this.t.isArrayExpression(resolved) && resolved.elements.length === 0;
    }

    private isWhitespace(node: t.Node) {
        const { t } = this;
        return (
            (t.isJSXText(node) && !node.value.trim()) ||
            t.isJSXEmptyExpression(node) ||
            (t.isStringLiteral(node) && !node.value.trim())
        );
    }

    private getStaticString(node: t.Node): string | undefined {
        const { t } = this;
        if (t.isStringLiteral(node)) {
            return node.value;
        }
        if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
            return node.quasis[0].value.cooked ?? undefined;
        }
        return undefined;
    }

    private getCalleeName(callee: t.Node): string | undefined {
        const { t } = this;
        if (t.isIdentifier(callee)) {
            return callee.name;
        }
        if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property)) {
            return callee.property.name;
        }
        if (t.isSequenceExpression(callee)) {
            return this.getCalleeName(callee.expressions[callee.expressions.length - 1]);
        }
        return undefined;
    }

    // Visits a function body without entering nested functions.
    private forEachOwnNode(node: t.Node, callback: (node: t.Node) => void) {
        const { t } = this;
        callback(node);
        for (const key of t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            for (const item of Array.isArray(child) ? child : [child]) {
                if (isNode(item) && !t.isFunction(item)) {
                    this.forEachOwnNode(item, callback);
                }
            }
        }
    }
}

// Leaf routes of a module's route trees, with their joined path and the chain of component
// candidates from the root route down.
export type FlatRoute = {
    path: string;
    chain: RouteComponentRef[][];
    lazy: boolean;
};

export function flattenRoutes(routes: ModuleRoute[]): FlatRoute[] {
    const flat: FlatRoute[] = [];
    const visit = (
        route: ModuleRoute,
        parentPath: string,
        chain: RouteComponentRef[][],
        lazy: boolean,
    ) => {
        if (route.dynamicPath) {
            return;
        }
        const path = joinRoutePath(parentPath, route.path);
        const ownChain = [...chain, route.components];
        const isLazy = lazy || !!route.lazy;
        if (route.children.length) {
            for (const child of route.children) {
                visit(child, path, ownChain, isLazy);
            }
        } else if (!route.opaqueChildren) {
            flat.push({ path, chain: ownChain, lazy: isLazy });
        }
    };
    for (const route of routes) {
        visit(route, '/', [], false);
    }
    return flat;
}

export function joinRoutePath(parent: string, segment: string | undefined): string {
    if (!segment) {
        return parent;
    }
    const joined = segment.startsWith('/') ? segment : `${parent}/${segment}`;
    return `/${joined.split('/').filter(Boolean).join('/')}`;
}

function unwrap(t: BabelTypesModule, node: t.Node): t.Node {
    if (t.isAwaitExpression(node)) {
        return unwrap(t, node.argument);
    }
    if (
        t.isTSAsExpression(node) ||
        t.isTSSatisfiesExpression(node) ||
        t.isTSNonNullExpression(node) ||
        t.isParenthesizedExpression(node)
    ) {
        return unwrap(t, node.expression);
    }
    return node;
}

function isNode(value: unknown): value is t.Node {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { type?: unknown }).type === 'string'
    );
}

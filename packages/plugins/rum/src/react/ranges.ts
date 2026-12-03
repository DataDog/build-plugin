// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type * as t from '@babel/types';

import { RANGES_SCHEMA_VERSION } from './constants';
import type { Catalogue, ChunkRanges, Ranges } from './types';

type BabelTypesModule = typeof import('@babel/types');
type ParseFn = (code: string, options: Record<string, unknown>) => t.File;

let babel: { parse: ParseFn; types: BabelTypesModule } | undefined;

const getBabel = () => {
    if (!babel) {
        /* eslint-disable global-require, @typescript-eslint/no-var-requires */
        babel = { parse: require('@babel/parser').parse, types: require('@babel/types') };
        /* eslint-enable global-require, @typescript-eslint/no-var-requires */
    }
    return babel;
};

// A quoted 8-character ID, the second argument of a stamp in minified or unminified code.
const QUOTED_ID_RX = /["'`]([0-9a-z]{8})["'`]/g;

export type EmittedChunk = { file: string; code: string };

/**
 * Offsets of every component and hook in the emitted chunks, after minification: the code range
 * of the function or class each stamp `<runtime>.s(<target>, "<id>")` points to. Stamps survive
 * minification because they run, and they reference the function they stamp, so it can't be
 * inlined away. Kept out of the catalogue: they need the final chunks, and the catalogue's hash is
 * injected into those chunks.
 */
export const buildRanges = (catalogue: Catalogue, chunks: EmittedChunk[]): Ranges => {
    const ids = new Set([...catalogue.components, ...catalogue.hooks].map((entry) => entry.id));
    return {
        schema: RANGES_SCHEMA_VERSION,
        build_id: catalogue.build_id,
        service: catalogue.service,
        version: catalogue.version,
        chunks: chunks
            .map((chunk) => scanChunk(chunk, ids))
            .filter((chunk): chunk is ChunkRanges => chunk !== undefined),
    };
};

export const scanChunk = (chunk: EmittedChunk, ids: Set<string>): ChunkRanges | undefined => {
    if (!hasStampedId(chunk.code, ids)) {
        return undefined;
    }
    const { parse, types } = getBabel();
    const ast = parse(chunk.code, { sourceType: 'unambiguous', errorRecovery: true });
    const ranges = new StampScanner(types, ids).scan(ast.program);
    if (ranges.length === 0) {
        return undefined;
    }
    return {
        file: chunk.file,
        length: chunk.code.length,
        line_starts: getLineStarts(chunk.code),
        ranges,
    };
};

const hasStampedId = (code: string, ids: Set<string>) => {
    for (const match of code.matchAll(QUOTED_ID_RX)) {
        if (ids.has(match[1])) {
            return true;
        }
    }
    return false;
};

// Offsets where each line starts, with the line terminators JavaScript engines count.
export const getLineStarts = (code: string): number[] => {
    const starts = [0];
    for (let index = 0; index < code.length; index++) {
        const char = code[index];
        if (char === '\r' && code[index + 1] === '\n') {
            index++;
            starts.push(index + 1);
        } else if (char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029') {
            starts.push(index + 1);
        }
    }
    return starts;
};

type Declaration = { node: t.Node; at: number };
// The declarations of a function or of the program, by name.
type Scope = Map<string, Declaration[]>;
type Stamp = { call: t.CallExpression; id: string; scopes: Scope[] };

class StampScanner {
    private readonly t: BabelTypesModule;
    private readonly ids: Set<string>;
    private readonly stamps: Stamp[] = [];

    constructor(types: BabelTypesModule, ids: Set<string>) {
        this.t = types;
        this.ids = ids;
    }

    scan(program: t.Program): ChunkRanges['ranges'] {
        this.visit(program, [new Map()]);
        const ranges = new Map<string, [number, number, string]>();
        for (const stamp of this.stamps) {
            const target = this.resolve(stamp.call.arguments[0], stamp.scopes, 0);
            if (target && target.start != null && target.end != null) {
                ranges.set(`${target.start}:${stamp.id}`, [target.start, target.end, stamp.id]);
            }
        }
        // Outer ranges first when they start at the same offset.
        return [...ranges.values()].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    }

    // `scopes` holds the declarations of each enclosing function, the program's first.
    private visit(node: t.Node, scopes: Scope[]) {
        const { t } = this;
        let inner = scopes;
        if (t.isFunction(node)) {
            inner = [...scopes, new Map()];
            if (t.isFunctionDeclaration(node) && node.id) {
                this.declare(scopes, node.id.name, node);
            }
        } else if (t.isClassDeclaration(node) && node.id) {
            this.declare(scopes, node.id.name, node);
        } else if (t.isVariableDeclarator(node) && t.isIdentifier(node.id) && node.init) {
            this.declare(scopes, node.id.name, node.init);
        } else if (
            t.isAssignmentExpression(node) &&
            node.operator === '=' &&
            t.isIdentifier(node.left)
        ) {
            this.declare(scopes, node.left.name, node.right);
        } else if (t.isCallExpression(node)) {
            this.recordStamp(node, scopes);
        }
        for (const key of t.VISITOR_KEYS[node.type] ?? []) {
            const child = (node as unknown as Record<string, unknown>)[key];
            for (const item of Array.isArray(child) ? child : [child]) {
                if (typeof item === 'object' && item !== null && typeof item.type === 'string') {
                    this.visit(item as t.Node, inner);
                }
            }
        }
    }

    private declare(scopes: Scope[], name: string, node: t.Node) {
        const scope = scopes[scopes.length - 1];
        const declarations = scope.get(name) ?? [];
        declarations.push({ node, at: node.start ?? 0 });
        scope.set(name, declarations);
    }

    private recordStamp(call: t.CallExpression, scopes: Scope[]) {
        const { t } = this;
        const { callee } = call;
        if (
            !t.isMemberExpression(callee) ||
            callee.computed ||
            !t.isIdentifier(callee.property, { name: 's' }) ||
            call.arguments.length < 2
        ) {
            return;
        }
        const id = this.getString(call.arguments[1]);
        if (id && this.ids.has(id)) {
            // Declarations seen later in the same scopes resolve too: the maps are shared.
            this.stamps.push({ call, id, scopes });
        }
    }

    private getString(node: t.Node): string | undefined {
        const { t } = this;
        if (t.isStringLiteral(node)) {
            return node.value;
        }
        if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
            return node.quasis[0].value.cooked ?? undefined;
        }
        return undefined;
    }

    // The function or class a stamp's target evaluates to: through identifiers, `memo()` and
    // `forwardRef()` calls, and comma expressions.
    private resolve(node: t.Node | undefined, scopes: Scope[], depth: number): t.Node | undefined {
        const { t } = this;
        if (!node || depth > 8) {
            return undefined;
        }
        if (t.isFunction(node) || t.isClass(node)) {
            return node;
        }
        if (t.isIdentifier(node)) {
            const declaration = this.lookup(node.name, node.start ?? 0, scopes);
            return declaration && this.resolve(declaration, scopes, depth + 1);
        }
        if (t.isCallExpression(node)) {
            return this.resolve(node.arguments[0], scopes, depth + 1);
        }
        if (t.isSequenceExpression(node)) {
            return this.resolve(node.expressions[node.expressions.length - 1], scopes, depth + 1);
        }
        return undefined;
    }

    // The innermost scope's declaration of `name`, the last one before `at` when there are several.
    private lookup(name: string, at: number, scopes: Scope[]): t.Node | undefined {
        for (let index = scopes.length - 1; index >= 0; index--) {
            const candidates = scopes[index].get(name);
            if (candidates) {
                const before = candidates.filter((declaration) => declaration.at <= at);
                return (before[before.length - 1] ?? candidates[0]).node;
            }
        }
        return undefined;
    }
}

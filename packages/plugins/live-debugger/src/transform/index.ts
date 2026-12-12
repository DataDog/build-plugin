// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { ParserPlugin } from '@babel/parser';
import type _traverse from '@babel/traverse';
import type * as BabelTypes from '@babel/types';
import { LIVE_DEBUGGER_CATCH_FUNCTION, LIVE_DEBUGGER_PROBES_FUNCTION } from '@dd/core/constants';
import type MagicStringType from 'magic-string';
import type { SourceMap } from 'magic-string';

import { LIVE_DEBUGGER_THROW_FUNCTION, SKIP_INSTRUMENTATION_COMMENT } from '../constants';
import type { DecoratorSyntax, FunctionKind } from '../types';

import type { BabelPath, BabelTypesModule } from './babel-path.types';
import { resolveCjsDefaultExport } from './cjs-interop';
import { getFunctionIdPath, stripQuery } from './functionIdPath';
import { createFunctionIdGenerator, getFunctionName, hashFunctionId } from './functionId';
import type { ReadableFunctionIds } from './functionId';
import { canInstrumentFunction, shouldSkipFunction } from './instrumentation';
import {
    assignsParameters,
    getLocalVariableDeclarations,
    getParameterNames,
    hasOffsetInRange,
    isParameterAlias,
    mayContainParameterAliases,
} from './scopeTracker';
import type { LocalVariableDeclaration } from './scopeTracker';

type TraverseFn = typeof _traverse;
type ParseFn = (
    code: string,
    options: {
        sourceType: 'unambiguous';
        plugins: ParserPlugin[];
        sourceFilename: string;
    },
) => BabelTypes.File;
type MagicStringConstructor = typeof import('magic-string').default;

/**
 * Optional peer dependencies that must be present at runtime for the
 * Live Debugger transform to work. They are declared as optional peer
 * dependencies on the published packages so users who don't enable the
 * plugin don't have to install them.
 */
const REQUIRED_PEER_DEPS = [
    '@babel/parser',
    '@babel/traverse',
    '@babel/types',
    'magic-string',
] as const;
type RequiredPeerDep = (typeof REQUIRED_PEER_DEPS)[number];

// Node attaches a string `code` to filesystem/module resolution errors.
type NodeModuleError = Error & { code?: string };

let hasLoadedTransformRuntime = false;
let parse: ParseFn;
let traverse: TraverseFn;
let babelTypes: BabelTypesModule;
let MagicString: MagicStringConstructor;

const getTransformRuntime = (): void => {
    if (!hasLoadedTransformRuntime) {
        // Lazy-load heavy peer deps only when we actually instrument a file.
        // `require()` (not `import()`) because the transform hook is synchronous.
        // `requireOptionalPeerDep` rewrites `MODULE_NOT_FOUND` into a message
        // pointing users at the install step.
        parse = requireOptionalPeerDep<{ parse: ParseFn }>('@babel/parser').parse;
        traverse = resolveCjsDefaultExport(
            requireOptionalPeerDep<TraverseFn | { default: TraverseFn }>('@babel/traverse'),
        );
        babelTypes = requireOptionalPeerDep<BabelTypesModule>('@babel/types');
        MagicString = resolveCjsDefaultExport(
            requireOptionalPeerDep<MagicStringConstructor | { default: MagicStringConstructor }>(
                'magic-string',
            ),
        );

        hasLoadedTransformRuntime = true;
    }
};

/**
 * Wrapper around `require()` that turns `MODULE_NOT_FOUND` into a clear,
 * actionable error pointing at our optional peer dependencies.
 *
 * The name is restricted to the list of known optional peer deps so each
 * require uses a literal string (survives bundling and satisfies lint rules).
 */
function requireOptionalPeerDep<T>(name: RequiredPeerDep): T {
    try {
        return loadKnownPeerDep(name) as T;
    } catch (error) {
        throw rewrapMissingPeerDepError(error);
    }
}

let customRequire: ((id: string) => unknown) | undefined;

export function setTransformRequire(req: (id: string) => unknown): void {
    customRequire = req;
    hasLoadedTransformRuntime = false;
}

function loadKnownPeerDep(name: RequiredPeerDep): unknown {
    if (customRequire) {
        return customRequire(name);
    }
    switch (name) {
        case '@babel/parser':
            // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
            return require('@babel/parser');
        case '@babel/traverse':
            // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
            return require('@babel/traverse');
        case '@babel/types':
            // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
            return require('@babel/types');
        case 'magic-string':
            // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
            return require('magic-string');
        default: {
            const exhaustive: never = name;
            throw new Error(`Unknown peer dependency: ${exhaustive as string}`);
        }
    }
}

function rewrapMissingPeerDepError(error: unknown): Error {
    if (!isMissingPeerDepError(error)) {
        return error instanceof Error ? error : new Error(String(error));
    }
    const missingDep = REQUIRED_PEER_DEPS.find((dep) => error.message.includes(dep));
    const target = missingDep ?? REQUIRED_PEER_DEPS.join(', ');
    return new Error(
        `Datadog Live Debugger could not load "${target}". ` +
            `It is an optional peer dependency that must be installed in your project ` +
            `when the \`liveDebugger\` plugin is enabled. Install the peer dependencies with: ` +
            `\`npm install --save-dev ${REQUIRED_PEER_DEPS.join(' ')}\` ` +
            `(or the yarn/pnpm/bun equivalent). ` +
            `Underlying error: ${error.message}`,
    );
}

function isMissingPeerDepError(error: unknown): error is NodeModuleError {
    if (!(error instanceof Error)) {
        return false;
    }
    const code = (error as NodeModuleError).code;
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
        return false;
    }
    return REQUIRED_PEER_DEPS.some((dep) => error.message.includes(dep));
}

export const HAS_FUNCTION_SYNTAX = /\bfunction\b|=>|\bclass\b|\)\s*\{/;

interface ReturnInfo {
    start: number;
    end: number;
    // Includes comments directly in front of the argument; see getReturnArgumentRange.
    argStart: number | undefined;
    argEnd: number | undefined;
    hasSequenceExpressionArgument: boolean;
    // True when the return is the brace-less body of an if, else, loop, label,
    // or with statement, where inserted statements need braces around them.
    isStatementBody: boolean;
}

interface FunctionTarget {
    functionStart: number;
    bodyStart: number;
    // Where an expression body's block prefix goes; see getExpressionBodyPrefixStart.
    bodyPrefixStart: number;
    bodyEnd: number;
    functionEnd: number;
    isExpressionBody: boolean;
    hasSequenceExpressionBody: boolean;
    aliasesExpressionBodySuperCall: boolean;
    needsTrailingReturn: boolean;
    useThisAlias: boolean;
    // What the hooks receive as the function's `this`; see getReceiverArg.
    receiverArg: string;
    bodyParenStart: number | undefined;
    directivesEnd: number | undefined;
    // The hash of the function's readable ID.
    functionId: string;
    probeVarName: string;
    probeIdx: string;
    entryVars: string[];
    // Whether the function may reassign a parameter, so the exit hooks need the parameters again.
    passesArgumentsAtExit: boolean;
    localVars: LocalVariableDeclaration[];
    returns: ReturnInfo[];
}

interface SuperCallTarget {
    start: number;
    end: number;
}

interface ConstructorThisAliasTarget {
    bodyStart: number;
    superCalls: SuperCallTarget[];
}

export interface TransformOptions {
    code: string;
    filePath: string;
    // Function ID paths are relative to it: the git repository root, or the build root outside one.
    repositoryRoot: string;
    honorSkipComments: boolean;
    functionTypes: FunctionKind[] | undefined;
    namedOnly: boolean;
    decorators: DecoratorSyntax;
    exceptionReplay: boolean;
    // Whether the bundler is known to make `this` at the top level of an ES module `undefined`.
    // Arrow functions there then pass `void 0` to the hooks; see getReceiverArg.
    hasUndefinedTopLevelThis: boolean;
}

// TypeScript files, which can't contain JSX. In them, `<number>value` is a type assertion, where
// the JSX grammar reads the start of an element.
const TYPESCRIPT_WITHOUT_JSX_PATTERN = /\.[cm]?ts$/i;

// Standard syntax that Babel 7.24 only parses with a plugin: `using` declarations, import
// attributes and `accessor` fields, which TypeScript also allows without decorators. Later
// versions parse the first two by default.
const STANDARD_SYNTAX_PLUGINS: ParserPlugin[] = [
    'explicitResourceManagement',
    'importAttributes',
    'decoratorAutoAccessors',
];

/**
 * Build the Babel parser plugin list for a module. Decorators are opt-in per proposal
 * because Babel cannot enable the legacy and Stage 3 grammars simultaneously.
 */
function getParserPlugins(decorators: DecoratorSyntax, filePath: string): ParserPlugin[] {
    // Other files get both grammars: JavaScript files can contain JSX, and TypeScript can come
    // under other names, such as the script of a Vue component.
    const moduleFile = stripQuery(filePath);
    const languagePlugins: ParserPlugin[] = TYPESCRIPT_WITHOUT_JSX_PATTERN.test(moduleFile)
        ? ['typescript']
        : ['jsx', 'typescript'];
    // TC39 Stage 3 decorators, or TypeScript's `experimentalDecorators` grammar, which also
    // allows parameter decorators.
    const decoratorsPlugin: ParserPlugin =
        decorators === 'modern' ? 'decorators' : 'decorators-legacy';

    return [...languagePlugins, decoratorsPlugin, ...STANDARD_SYNTAX_PLUGINS];
}

export interface TransformResult {
    code: string;
    map?: SourceMap;
    // The readable IDs of the instrumented functions.
    readableIds: ReadableFunctionIds;
    failedCount: number;
    instrumentedCount: number;
    skippedByCommentCount: number;
    skippedFileCount: number;
    skippedUnsupportedCount: number;
    totalFunctions: number;
}

/**
 * Transform JavaScript code to add Live Debugger instrumentation.
 * Uses Babel to parse and read the AST, then MagicString for injection.
 */
export function transformCode(options: TransformOptions): TransformResult {
    const {
        code,
        filePath,
        repositoryRoot,
        honorSkipComments,
        functionTypes,
        namedOnly,
        decorators,
        exceptionReplay,
        hasUndefinedTopLevelThis,
    } = options;

    let failedCount = 0;
    let instrumentedCount = 0;
    let skippedByCommentCount = 0;
    let skippedUnsupportedCount = 0;
    let totalFunctions = 0;

    if (containsUnsupportedImports(code)) {
        return {
            code,
            readableIds: {},
            failedCount,
            instrumentedCount,
            skippedByCommentCount,
            skippedFileCount: 1,
            skippedUnsupportedCount,
            totalFunctions,
        };
    }

    if (!HAS_FUNCTION_SYNTAX.test(code)) {
        return {
            code,
            readableIds: {},
            failedCount,
            instrumentedCount,
            skippedByCommentCount,
            skippedFileCount: 0,
            skippedUnsupportedCount,
            totalFunctions,
        };
    }

    getTransformRuntime();
    const ast = parse(code, {
        sourceType: 'unambiguous',
        plugins: getParserPlugins(decorators, filePath),
        sourceFilename: filePath,
    });

    // Babel parses a file as a module when it has module syntax, such as `import` or `export`.
    // Other files keep `this`: they may be CommonJS, which a later plugin can still convert.
    const isModule = ast.program.sourceType === 'module';
    const hasUndefinedModuleThis = hasUndefinedTopLevelThis && isModule;

    // Read-only traverse: collect instrumentation targets without mutating the AST
    const targets: FunctionTarget[] = [];
    const constructorBodyStartsByNode = new Map<BabelTypes.Node, number>();
    const constructorsUsingThisAlias = new Set<BabelTypes.Node>();
    const superCallsByConstructorNode = new Map<BabelTypes.Node, SuperCallTarget[]>();
    const functionIdPath = getFunctionIdPath(filePath, repositoryRoot);
    const functionIds = createFunctionIdGenerator(functionIdPath, babelTypes);
    const readableIds: ReadableFunctionIds = {};
    // Offsets of the identifiers named `arguments` or `eval`, which can reassign parameters without
    // assigning their bindings. Only collected in files that may contain them.
    const parameterAliasOffsets: number[] = [];
    const parameterAliasVisitor = mayContainParameterAliases(code)
        ? {
              Identifier(path: BabelPath<BabelTypes.Identifier>) {
                  if (isParameterAlias(path.node.name)) {
                      parameterAliasOffsets.push(path.node.start!);
                  }
              },
          }
        : {};
    let probeVarCounter = 0;

    // @babel/parser and @babel/traverse bundle separate copies of @babel/types,
    // causing a structural type mismatch. The cast is safe: parse() returns a
    // valid AST that traverse() accepts at runtime.
    traverse(ast as unknown as BabelTypes.Node, {
        ...parameterAliasVisitor,
        Class: {
            enter(path: BabelPath<BabelTypes.Class>) {
                functionIds.enterClass(path);
            },
            exit() {
                functionIds.exit();
            },
        },
        Function: {
            enter(path: BabelPath<BabelTypes.Function>) {
                totalFunctions++;
                // Before the skip checks, so skipped functions don't change the IDs of other functions.
                const readableId = functionIds.enterFunction(path);

                const derivedConstructor = getDerivedConstructor(path, babelTypes);
                if (derivedConstructor) {
                    constructorBodyStartsByNode.set(
                        derivedConstructor,
                        derivedConstructor.body.start!,
                    );
                    superCallsByConstructorNode.set(
                        derivedConstructor,
                        getSuperCallTargets(derivedConstructor.body.body, babelTypes),
                    );
                }

                if (!canInstrumentFunction(path, babelTypes)) {
                    skippedUnsupportedCount++;
                    return;
                }

                if (
                    honorSkipComments &&
                    shouldSkipFunction(path, SKIP_INSTRUMENTATION_COMMENT, babelTypes)
                ) {
                    skippedByCommentCount++;
                    return;
                }

                if (
                    functionTypes &&
                    !functionTypes.includes(getFunctionKind(path.node, babelTypes))
                ) {
                    skippedUnsupportedCount++;
                    return;
                }

                if (namedOnly && !getFunctionName(path, babelTypes)) {
                    skippedUnsupportedCount++;
                    return;
                }

                try {
                    const node = path.node;
                    const functionId = hashFunctionId(readableId);
                    const idx = probeVarCounter++;
                    const probeVarName = `$dd_p${idx}`;
                    const entryVars = getParameterNames(node, babelTypes);
                    // Completed once the traversal has found the `arguments` and `eval` identifiers.
                    const passesArgumentsAtExit = assignsParameters(path, entryVars, babelTypes);
                    const localVars = getLocalVariableDeclarations(node, babelTypes);

                    const isExpressionBody =
                        babelTypes.isArrowFunctionExpression(node) &&
                        !babelTypes.isBlockStatement(node.body);
                    const hasSequenceExpressionBody =
                        isExpressionBody && babelTypes.isSequenceExpression(node.body);
                    const constructorPath = getDerivedConstructorForLexicalThis(path, babelTypes);
                    const useThisAlias = constructorPath != null;
                    if (constructorPath) {
                        constructorsUsingThisAlias.add(constructorPath.node);
                        constructorBodyStartsByNode.set(
                            constructorPath.node,
                            constructorPath.node.body.start!,
                        );
                    }
                    const thisSource = getThisSource(path, babelTypes);
                    const hasUndefinedThis =
                        thisSource === 'namespace-or-enum' ||
                        thisSource === 'derived-constructor-parameters' ||
                        (thisSource === 'top-level' && hasUndefinedModuleThis);
                    const receiverArg = getReceiverArg(useThisAlias, hasUndefinedThis);

                    const returns: ReturnInfo[] = [];
                    const needsTrailingReturn =
                        isExpressionBody ||
                        !babelTypes.isBlockStatement(node.body) ||
                        !alwaysReturns(node.body.body, babelTypes);
                    if (!isExpressionBody && babelTypes.isBlockStatement(node.body)) {
                        collectReturnStatements(code, node.body.body, returns, babelTypes, false);
                    }

                    let directivesEnd: number | undefined;
                    if (
                        !isExpressionBody &&
                        babelTypes.isBlockStatement(node.body) &&
                        node.body.directives.length > 0
                    ) {
                        const lastDirective = node.body.directives[node.body.directives.length - 1];
                        directivesEnd = lastDirective.end!;
                    }

                    targets.push({
                        functionStart: node.start!,
                        bodyStart: node.body.start!,
                        bodyPrefixStart: getExpressionBodyPrefixStart(code, node.body),
                        bodyEnd: node.body.end!,
                        functionEnd: node.end!,
                        isExpressionBody,
                        hasSequenceExpressionBody,
                        aliasesExpressionBodySuperCall:
                            useThisAlias &&
                            isExpressionBody &&
                            isSuperCallExpression(node.body, babelTypes),
                        needsTrailingReturn,
                        useThisAlias,
                        receiverArg,
                        bodyParenStart:
                            isExpressionBody && typeof node.body.extra?.parenStart === 'number'
                                ? node.body.extra.parenStart
                                : undefined,
                        directivesEnd,
                        functionId,
                        probeVarName,
                        probeIdx: String(idx),
                        entryVars,
                        passesArgumentsAtExit,
                        localVars,
                        returns,
                    });

                    readableIds[functionId] = readableId;
                    instrumentedCount++;
                } catch (error) {
                    failedCount++;
                }
            },
            exit() {
                functionIds.exit();
            },
        },
    });

    if (instrumentedCount === 0) {
        return {
            code,
            readableIds,
            failedCount,
            instrumentedCount,
            skippedByCommentCount,
            skippedFileCount: 0,
            skippedUnsupportedCount,
            totalFunctions,
        };
    }

    // Any `arguments` or `eval` inside a function, including in nested functions, may reassign its
    // parameters.
    parameterAliasOffsets.sort((a, b) => a - b);
    for (const target of targets) {
        if (
            !target.passesArgumentsAtExit &&
            target.entryVars.length > 0 &&
            hasOffsetInRange(parameterAliasOffsets, target.functionStart, target.functionEnd)
        ) {
            target.passesArgumentsAtExit = true;
        }
    }

    const s = new MagicString(code);
    const superCallRangesHandledByExpressionBodies =
        getSuperCallRangesHandledByExpressionBodies(targets);
    const constructorThisAliasTargets = getConstructorThisAliasTargets(
        constructorsUsingThisAlias,
        constructorBodyStartsByNode,
        superCallsByConstructorNode,
        superCallRangesHandledByExpressionBodies,
    );

    // Process inner (deeper) functions before outer ones so same-side
    // MagicString insertions at shared positions stack in the correct order.
    for (let i = targets.length - 1; i >= 0; i--) {
        injectInstrumentation(s, code, targets[i], exceptionReplay);
    }
    for (const target of constructorThisAliasTargets) {
        injectConstructorThisAlias(s, code, target);
    }

    return {
        code: s.toString(),
        map: s.generateMap({ source: filePath, hires: true }),
        readableIds,
        failedCount,
        instrumentedCount,
        skippedByCommentCount,
        skippedFileCount: 0,
        skippedUnsupportedCount,
        totalFunctions,
    };
}

/**
 * Inject instrumentation for a single function.
 */
function injectInstrumentation(
    s: MagicStringType,
    code: string,
    target: FunctionTarget,
    exceptionReplay: boolean,
): void {
    const {
        probeVarName,
        probeIdx,
        functionId,
        entryVars,
        passesArgumentsAtExit,
        localVars,
        returns,
        bodyStart,
        bodyPrefixStart,
        bodyEnd,
        functionEnd,
        isExpressionBody,
        hasSequenceExpressionBody,
        aliasesExpressionBodySuperCall,
        useThisAlias,
        receiverArg,
        bodyParenStart,
        directivesEnd,
    } = target;

    const rvVarName = `$dd_rv${probeIdx}`;

    const entryVarsList = entryVars.join(', ');

    const hasParams = entryVarsList !== '';

    const entryArgs = `{${entryVarsList}}`;
    const argsArg = hasParams ? `, ${entryArgs}` : '';
    // The SDK keeps the receiver and the arguments the entry hook got, so the exit hooks only get
    // the arguments again when the function may reassign one. The receiver of a call can't change,
    // except `$dd_t`, which stands for `this` in arrows inside derived constructors and is only set
    // once `super()` returns.
    const exitArgs = hasParams && passesArgumentsAtExit ? entryArgs : undefined;
    const exitReceiver = useThisAlias ? receiverArg : undefined;
    // What a `$dd_return` call passes after the handle: the return value, the locals in scope at
    // the exit, then the arguments and the receiver when they need passing again.
    const getReturnHookArguments = (returnValue: string | undefined, exitPosition: number) => {
        const locals = getLocalCaptureArg(localVars, exitPosition);
        return formatOptionalArguments([returnValue, locals, exitArgs, exitReceiver]);
    };

    // `$dd_entry` swaps the probe list for a handle identifying this invocation
    // (undefined when no probe produced an entry), reusing the same binding so
    // every exit hook pairs with its own entry state, not a concurrent call's.
    //
    // The guard keeps the function from throwing where `$dd_probes` isn't defined:
    // before the Browser Debugger SDK initializes, and in global scopes without the
    // SDK, such as a sandboxed iframe or a worker. It reads `globalThis` instead of
    // using `typeof`, which minifiers turn into a relational string comparison that
    // engines don't fast-path. It adds no string literal, which RUM privacy would
    // collect, and keeps the bare call whose function ID RUM privacy leaves inline.
    // It tests the value's truthiness rather than comparing it with `void 0`, which
    // parses faster but costs a few nanoseconds more per call in some of V8's tiers.
    const probeDecl = `let ${probeVarName} = globalThis.${LIVE_DEBUGGER_PROBES_FUNCTION} && ${LIVE_DEBUGGER_PROBES_FUNCTION}('${functionId}');`;
    const entryCall = `if (${probeVarName}) ${probeVarName} = $dd_entry(${probeVarName}, ${receiverArg}${argsArg});`;
    // Exception Replay calls `$dd_catch` for every exception leaving the function, whether or not
    // a probe is active, so the SDK can capture the arguments of each frame the exception passes
    // through. It also gets the invocation handle, so it reports the exception to the function's
    // probes too, in place of `$dd_throw`. The handle goes last, where an SDK that predates it
    // ignores it. The guard and the bare call with a literal function ID follow `$dd_probes`, for
    // the same reasons.
    const throwHook = exceptionReplay
        ? `if (globalThis.${LIVE_DEBUGGER_CATCH_FUNCTION}) ${LIVE_DEBUGGER_CATCH_FUNCTION}('${functionId}', $dd_e, ${receiverArg}, ${hasParams ? entryArgs : 'void 0'}, ${probeVarName});`
        : `if (${probeVarName}) ${LIVE_DEBUGGER_THROW_FUNCTION}(${probeVarName}, $dd_e${formatOptionalArguments([exitArgs, exitReceiver])});`;
    const catchBlock = `catch($dd_e) { ${throwHook} throw $dd_e; }`;

    if (isExpressionBody) {
        // Arrow expression body: (a) => expr
        // Wrap in block body with temp variable to avoid duplicating nested expressions

        // Handle parenthesized expression bodies: () => ({key: value})
        // The parentheses must be removed when converting to a block body,
        // otherwise the output would be => ({block_code}) which is a syntax error.
        // Babel stores nested bodies like `((1))` as body `1`, so every wrapper
        // paren around the body range must be removed before injecting a block.
        //
        // Blank the paren with `update(..., '')` rather than `remove()`. When the
        // body is itself an instrumented function whose end abuts the closing
        // paren (e.g. `(a) => ((b) => a + b)`), that inner function has already
        // appended its instrumentation suffix to the same offset. `remove()`
        // clears the chunk's intro/outro and would drop that suffix, producing
        // invalid JavaScript; `update()` edits the content only and preserves it.
        if (bodyParenStart != null) {
            const openingParens = getLeadingWrapperParens(code, bodyParenStart, bodyStart);
            const closingParens = getTrailingWrapperParens(code, bodyEnd, functionEnd);
            const parenCount = Math.min(openingParens.length, closingParens.length);

            for (let i = 0; i < parenCount; i++) {
                const openingParen = openingParens[i];
                const closingParen = closingParens[i];
                s.update(openingParen, openingParen + 1, '');
                s.update(closingParen, closingParen + 1, '');
            }
        }

        const prefix = [
            '{',
            probeDecl,
            'try {',
            entryCall,
            aliasesExpressionBodySuperCall
                ? `const ${rvVarName} = ($dd_t = `
                : `const ${rvVarName} = `,
        ]
            .filter(Boolean)
            .join('\n');

        const returnHookArguments = getReturnHookArguments(rvVarName, bodyEnd);
        let expressionSuffix = hasSequenceExpressionBody ? ');' : ';';
        if (aliasesExpressionBodySuperCall) {
            expressionSuffix = hasSequenceExpressionBody ? '));' : ');';
        }
        const suffix = [
            expressionSuffix,
            `if (${probeVarName}) $dd_return(${probeVarName}${returnHookArguments});`,
            `return ${rvVarName};`,
            `} ${catchBlock}`,
            '}',
        ].join('\n');

        // Anchor each injected line to the original expression's location by
        // editing the first boundary char and appending after the body. This
        // avoids overwriting nested function instrumentation when a curried
        // arrow's expression body ends at the inner function's closing brace.
        // For a single-char body (e.g. `() => 1`) the two ranges would
        // collide, so we fall back to one update covering the whole body.
        // The prefix goes in front of comments directly before the body, so the
        // `const $dd_rvN = ` assignment keeps annotations like `/* @__PURE__ */`
        // next to the expression they mark.
        if (bodyEnd - bodyPrefixStart >= 2) {
            const bodyPrefix = hasSequenceExpressionBody
                ? `${prefix}(${code[bodyPrefixStart]}`
                : prefix + code[bodyPrefixStart];
            s.update(bodyPrefixStart, bodyPrefixStart + 1, bodyPrefix);
            s.appendRight(bodyEnd, suffix);
        } else {
            s.update(bodyStart, bodyEnd, prefix + code.slice(bodyStart, bodyEnd) + suffix);
        }
    } else {
        // Block body function
        const preamble = [probeDecl, 'try {', `let ${rvVarName};`, entryCall]
            .filter(Boolean)
            .join('\n');

        // Wrap return statements BEFORE the boundary updates so that when
        // a semicolon-free final return shares its argEnd position with
        // bodyEnd - 1, the return suffix is appended to the preceding chunk
        // (its outro) and ends up before the postamble in the generated code.
        for (const ret of returns) {
            if (ret.argStart != null && ret.argEnd != null) {
                // return EXPR; → return ($dd_rvN = EXPR, probe ? $dd_return(...) : $dd_rvN);
                const assignmentPrefix = ret.hasSequenceExpressionArgument
                    ? `(${rvVarName} = (`
                    : `(${rvVarName} = `;
                const assignmentSuffix = ret.hasSequenceExpressionArgument ? ')' : '';
                const returnHookArguments = getReturnHookArguments(rvVarName, ret.start);

                s.appendLeft(ret.argStart, assignmentPrefix);
                s.appendRight(
                    ret.argEnd,
                    `${assignmentSuffix}, ${probeVarName} ? $dd_return(${probeVarName}${returnHookArguments}) : ${rvVarName})`,
                );
            } else {
                // return; → if (probe) $dd_return(...); return;
                const returnHookArguments = getReturnHookArguments(undefined, ret.start);
                const returnReport = `if (${probeVarName}) $dd_return(${probeVarName}${returnHookArguments}); `;
                if (ret.isStatementBody) {
                    // if (x) return; → if (x) { if (probe) $dd_return(...); return; }
                    // Without the braces, only the report would stay conditional.
                    s.appendLeft(ret.start, `{ ${returnReport}`);
                    s.appendRight(ret.end, ' }');
                } else {
                    s.appendLeft(ret.start, returnReport);
                }
            }
        }

        // Wrap the boundary character (last directive char or the body's
        // opening `{`) with `<char><preamble>`. Editing through `update()`
        // makes magic-string emit a source-map segment for every line of
        // the new content, all anchored at that boundary char's location —
        // so injected preamble lines map to the function's own line instead
        // of to nothing.
        //
        // For directives, an additional leading newline keeps the preamble
        // on its own line (the directive's trailing `;` already ends a
        // statement, but its terminator stays on the directive's line).
        if (directivesEnd != null) {
            const anchor = directivesEnd - 1;
            s.update(anchor, directivesEnd, `${code[anchor]}\n${preamble}`);
        } else {
            s.update(bodyStart, bodyStart + 1, `${code[bodyStart]}${preamble}`);
        }

        // Build the postamble. The optional trailing-return helper is
        // included here (rather than as a separate appendLeft) so that the
        // single boundary update for `}` covers it; this keeps the trailing
        // helper's source-map segment anchored to the closing brace too.
        const trailingReturnHookArguments = getReturnHookArguments(undefined, bodyEnd);
        const trailingReturn = target.needsTrailingReturn
            ? `if (${probeVarName}) $dd_return(${probeVarName}${trailingReturnHookArguments});\n`
            : '';
        const postamble = `\n${trailingReturn}} ${catchBlock}\n`;
        s.update(bodyEnd - 1, bodyEnd, `${postamble}${code[bodyEnd - 1]}`);
    }
}

function injectConstructorThisAlias(
    s: MagicStringType,
    code: string,
    target: ConstructorThisAliasTarget,
): void {
    s.update(target.bodyStart, target.bodyStart + 1, `${code[target.bodyStart]}let $dd_t;`);

    for (const superCall of target.superCalls) {
        s.appendLeft(superCall.start, '($dd_t = ');
        s.appendLeft(superCall.end, ')');
    }
}

function getSuperCallTargets(
    statements: BabelTypes.Statement[],
    typesModule: BabelTypesModule,
): SuperCallTarget[] {
    const targets: SuperCallTarget[] = [];
    for (const statement of statements) {
        collectSuperCallTargetsFromNode(statement, targets, typesModule);
    }

    return targets;
}

function collectSuperCallTargetsFromNode(
    node: BabelTypes.Node,
    targets: SuperCallTarget[],
    typesModule: BabelTypesModule,
): void {
    if (isSuperCallExpression(node, typesModule)) {
        targets.push({
            start: node.start!,
            end: node.end!,
        });
    }

    const values = Object.values(node);
    for (const value of values) {
        if (Array.isArray(value)) {
            for (const item of value) {
                collectSuperCallTargetsFromUnknown(item, targets, typesModule);
            }
        } else {
            collectSuperCallTargetsFromUnknown(value, targets, typesModule);
        }
    }
}

function collectSuperCallTargetsFromUnknown(
    value: unknown,
    targets: SuperCallTarget[],
    typesModule: BabelTypesModule,
): void {
    if (!typesModule.isNode(value)) {
        return;
    }

    if (typesModule.isFunction(value) && !typesModule.isArrowFunctionExpression(value)) {
        return;
    }

    collectSuperCallTargetsFromNode(value, targets, typesModule);
}

function getConstructorThisAliasTargets(
    constructorsUsingThisAlias: Set<BabelTypes.Node>,
    constructorBodyStartsByNode: Map<BabelTypes.Node, number>,
    superCallsByConstructorNode: Map<BabelTypes.Node, SuperCallTarget[]>,
    superCallRangesHandledByExpressionBodies: Set<string>,
): ConstructorThisAliasTarget[] {
    const targets: ConstructorThisAliasTarget[] = [];

    for (const constructorNode of constructorsUsingThisAlias) {
        const bodyStart = constructorBodyStartsByNode.get(constructorNode);
        if (bodyStart == null) {
            continue;
        }

        targets.push({
            bodyStart,
            superCalls: (superCallsByConstructorNode.get(constructorNode) ?? []).filter(
                (superCall) =>
                    !superCallRangesHandledByExpressionBodies.has(getRangeKey(superCall)),
            ),
        });
    }

    return targets;
}

function getSuperCallRangesHandledByExpressionBodies(targets: FunctionTarget[]): Set<string> {
    const ranges = new Set<string>();
    for (const target of targets) {
        if (target.aliasesExpressionBodySuperCall) {
            ranges.add(getRangeKey({ start: target.bodyStart, end: target.bodyEnd }));
        }
    }

    return ranges;
}

function getRangeKey(range: SuperCallTarget): string {
    return `${range.start}:${range.end}`;
}

function getDerivedConstructor(
    path: BabelPath<BabelTypes.Function>,
    typesModule: BabelTypesModule,
): BabelTypes.ClassMethod | undefined {
    if (
        typesModule.isClassMethod(path.node) &&
        path.node.kind === 'constructor' &&
        isDerivedClassMethod(path, typesModule)
    ) {
        return path.node;
    }

    return undefined;
}

/**
 * The derived constructor whose `this` an arrow function reads through the `$dd_t` alias the
 * constructor's body declares. Arrows in its parameters can't see the alias; see getThisSource.
 */
function getDerivedConstructorForLexicalThis(
    path: BabelPath,
    typesModule: BabelTypesModule,
): BabelPath<BabelTypes.ClassMethod> | undefined {
    if (typesModule.isFunction(path.node) && !typesModule.isArrowFunctionExpression(path.node)) {
        return undefined;
    }

    let child: BabelTypes.Node = path.node;
    let current = path.parentPath;
    while (current) {
        const node = current.node;
        if (typesModule.isClassMethod(node) && node.kind === 'constructor') {
            if (!isDerivedClassMethod(current, typesModule) || node.body !== child) {
                return undefined;
            }

            return {
                node,
                parent: current.parent,
                parentPath: current.parentPath,
                scope: current.scope,
            };
        }

        if (typesModule.isFunction(node)) {
            if (typesModule.isArrowFunctionExpression(node)) {
                child = node;
                current = current.parentPath;
                continue;
            }

            return undefined;
        }

        child = node;
        current = current.parentPath;
    }

    return undefined;
}

/**
 * What the hooks receive as the function's `this`.
 *
 * Where `this` is known to be `undefined`, `void 0` is passed instead. An injected `this` at the
 * top level of a module makes Rollup warn THIS_IS_UNDEFINED. Where Rollup can't map the
 * warning's position in injected code back to the source, it also warns SOURCEMAP_ERROR. Vite
 * hides the first warning but shows the second. `void 0` is also passed where esbuild rejects
 * `this` as an error: in the body of a TypeScript namespace or enum, which TypeScript compiles
 * into a function called without a receiver, and in the parameters of a function there. It's
 * passed in the parameters of a derived constructor too, where reading `this` throws until
 * `super()` returns, so arrows there don't report their receiver even when they run later.
 * Unlike `undefined`, `void 0` can't refer to a local variable.
 */
function getReceiverArg(useThisAlias: boolean, hasUndefinedThis: boolean): string {
    if (useThisAlias) {
        return '$dd_t';
    }
    if (hasUndefinedThis) {
        return 'void 0';
    }
    return 'this';
}

/**
 * Where a function's `this` comes from. Arrow functions inherit it from the code around them.
 * - 'bound': the function binds it, or a function or class around it does.
 * - 'top-level': the file's top-level `this`.
 * - 'namespace-or-enum': the body of a TypeScript namespace or enum, where esbuild rejects
 *   `this`. That includes the parameters of a function there, though they get its `this`.
 * - 'derived-constructor-parameters': the parameters of a derived constructor. Reading `this`
 *   there throws until `super()` returns, and the `$dd_t` alias its body declares for arrows in
 *   it is out of scope.
 */
type ThisSource = 'bound' | 'top-level' | 'namespace-or-enum' | 'derived-constructor-parameters';

function getThisSource(
    path: BabelPath<BabelTypes.Function>,
    typesModule: BabelTypesModule,
): ThisSource {
    if (!typesModule.isArrowFunctionExpression(path.node)) {
        return 'bound';
    }

    let child: BabelTypes.Node = path.node;
    // Parameters get the `this` of their function, but esbuild rejects it there wherever it
    // rejects it around the function.
    let isInParameters = false;
    let current = path.parentPath;
    while (current) {
        const node = current.node;
        if (typesModule.isProgram(node)) {
            return isInParameters ? 'bound' : 'top-level';
        }
        if (typesModule.isTSModuleDeclaration(node) || typesModule.isTSEnumDeclaration(node)) {
            return 'namespace-or-enum';
        }
        if (isParameterOf(node, child, typesModule)) {
            // An arrow in the parameters of a function there gets the function's `this` instead.
            if (
                !isInParameters &&
                typesModule.isClassMethod(node) &&
                node.kind === 'constructor' &&
                isDerivedClassMethod(current, typesModule)
            ) {
                return 'derived-constructor-parameters';
            }
            isInParameters = true;
        } else if (bindsThisFor(node, child, typesModule)) {
            return 'bound';
        }

        child = node;
        current = current.parentPath;
    }

    return 'bound';
}

function isParameterOf(
    node: BabelTypes.Node,
    child: BabelTypes.Node,
    typesModule: BabelTypesModule,
): boolean {
    return (
        typesModule.isFunction(node) &&
        !typesModule.isArrowFunctionExpression(node) &&
        node.params.some((param) => param === child)
    );
}

/**
 * Whether the node binds the `this` of the code in its child node, apart from parameters.
 *
 * A function that isn't an arrow binds it in its body, and a class in its field initializers and
 * static blocks. Computed member keys, member decorators and the `extends` clause get the `this`
 * around the class.
 */
function bindsThisFor(
    node: BabelTypes.Node,
    child: BabelTypes.Node,
    typesModule: BabelTypesModule,
): boolean {
    if (typesModule.isFunction(node)) {
        return !typesModule.isArrowFunctionExpression(node) && node.body === child;
    }
    if (
        typesModule.isClassProperty(node) ||
        typesModule.isClassPrivateProperty(node) ||
        typesModule.isClassAccessorProperty(node)
    ) {
        return node.value === child;
    }

    return typesModule.isStaticBlock(node);
}

function isSuperCallExpression(
    node: BabelTypes.Node,
    typesModule: BabelTypesModule,
): node is BabelTypes.CallExpression {
    return typesModule.isCallExpression(node) && typesModule.isSuper(node.callee);
}

function isDerivedClassMethod(path: BabelPath, typesModule: BabelTypesModule): boolean {
    const classPath = path.parentPath?.parentPath;
    if (!classPath) {
        return false;
    }

    const classNode = classPath.node;
    return (
        (typesModule.isClassDeclaration(classNode) || typesModule.isClassExpression(classNode)) &&
        classNode.superClass != null
    );
}

/**
 * Format the optional arguments that follow a hook's required ones, each with a leading comma.
 * Trailing undefined arguments are left out, and the others are written as `void 0`, which,
 * unlike `undefined`, an application binding can't shadow.
 */
function formatOptionalArguments(args: (string | undefined)[]): string {
    let count = args.length;
    while (count > 0 && args[count - 1] === undefined) {
        count--;
    }

    let formatted = '';
    for (let i = 0; i < count; i++) {
        formatted += `, ${args[i] ?? 'void 0'}`;
    }
    return formatted;
}

function getLeadingWrapperParens(code: string, start: number, end: number): number[] {
    return collectWrapperParens(code, start, end, '(');
}

function getTrailingWrapperParens(code: string, start: number, end: number): number[] {
    return collectWrapperParens(code, start, end, ')');
}

/**
 * Collect the positions of wrapper parens around an arrow expression body or a
 * return argument.
 *
 * Only whitespace, comments, and the wrapping parens themselves can appear
 * between the outermost paren and the expression (leading), and only those plus
 * a `;` between the expression and the arrow's or return statement's end
 * (trailing). Comments are skipped so that parens inside a comment are not
 * mistaken for wrapper parens, which would otherwise misalign removal and emit
 * invalid JavaScript.
 *
 * Any `/` in this range necessarily starts a comment (division/regex are not
 * grammatically valid here), so no string/regex handling is required.
 */
function collectWrapperParens(
    code: string,
    start: number,
    end: number,
    paren: '(' | ')',
): number[] {
    const parens: number[] = [];
    let i = start;
    while (i < end) {
        const char = code[i];
        if (char === '/') {
            const next = code[i + 1];
            if (next === '/') {
                i += 2;
                while (i < end && code[i] !== '\n') {
                    i++;
                }
                continue;
            }
            if (next === '*') {
                i += 2;
                while (i < end && !(code[i] === '*' && code[i + 1] === '/')) {
                    i++;
                }
                i += 2;
                continue;
            }
        } else if (char === paren) {
            parens.push(i);
        }
        i++;
    }
    return parens;
}

function getLocalCaptureArg(
    localVars: LocalVariableDeclaration[],
    exitPosition: number,
): string | undefined {
    const availableLocals = localVars
        .filter(
            ({ declarationEnd, temporalDeadZones }) =>
                declarationEnd <= exitPosition &&
                !isInTemporalDeadZone(temporalDeadZones, exitPosition),
        )
        .map(({ name }) => name);

    if (availableLocals.length === 0) {
        return undefined;
    }

    return `{${availableLocals.join(', ')}}`;
}

function isInTemporalDeadZone(
    temporalDeadZones: LocalVariableDeclaration['temporalDeadZones'],
    position: number,
): boolean {
    return temporalDeadZones.some(({ start, end }) => start <= position && position < end);
}

/**
 * Recursively collect return statements within a function body,
 * skipping nested function/class bodies.
 */
function collectReturnStatements(
    code: string,
    statements: BabelTypes.Statement[],
    returns: ReturnInfo[],
    typesModule: BabelTypesModule,
    isStatementBody: boolean,
): void {
    for (const stmt of statements) {
        if (typesModule.isReturnStatement(stmt)) {
            const argumentRange = stmt.argument
                ? getReturnArgumentRange(code, stmt.argument, stmt.end!)
                : undefined;
            returns.push({
                start: stmt.start!,
                end: stmt.end!,
                argStart: argumentRange?.start,
                argEnd: argumentRange?.end,
                hasSequenceExpressionArgument: typesModule.isSequenceExpression(stmt.argument),
                isStatementBody,
            });
            continue;
        }

        if (typesModule.isFunctionDeclaration(stmt) || typesModule.isClassDeclaration(stmt)) {
            continue;
        }

        if (typesModule.isBlockStatement(stmt)) {
            collectReturnStatements(code, stmt.body, returns, typesModule, false);
        } else if (typesModule.isIfStatement(stmt)) {
            collectReturnStatements(code, [stmt.consequent], returns, typesModule, true);
            if (stmt.alternate) {
                collectReturnStatements(code, [stmt.alternate], returns, typesModule, true);
            }
        } else if (
            typesModule.isForStatement(stmt) ||
            typesModule.isForInStatement(stmt) ||
            typesModule.isForOfStatement(stmt) ||
            typesModule.isWhileStatement(stmt) ||
            typesModule.isDoWhileStatement(stmt)
        ) {
            collectReturnStatements(code, [stmt.body], returns, typesModule, true);
        } else if (typesModule.isSwitchStatement(stmt)) {
            for (const caseClause of stmt.cases) {
                collectReturnStatements(code, caseClause.consequent, returns, typesModule, false);
            }
        } else if (typesModule.isTryStatement(stmt)) {
            collectReturnStatements(code, stmt.block.body, returns, typesModule, false);
            if (stmt.handler) {
                collectReturnStatements(code, stmt.handler.body.body, returns, typesModule, false);
            }
            if (stmt.finalizer) {
                collectReturnStatements(code, stmt.finalizer.body, returns, typesModule, false);
            }
        } else if (typesModule.isLabeledStatement(stmt)) {
            collectReturnStatements(code, [stmt.body], returns, typesModule, true);
        } else if (typesModule.isWithStatement(stmt)) {
            collectReturnStatements(code, [stmt.body], returns, typesModule, true);
        }
    }
}

/**
 * Start of the comments directly in front of `position` (separated only by
 * whitespace), or `position` itself when there are none. Inserting code there
 * instead of at the node keeps annotations like `/* @__PURE__ *\/` directly in
 * front of the call they mark; bundlers ignore them anywhere else.
 */
function getStartWithLeadingComments(
    code: string,
    node: BabelTypes.Node,
    position: number,
): number {
    let start = position;
    const comments = node.leadingComments ?? [];
    for (let i = comments.length - 1; i >= 0; i--) {
        const { start: commentStart, end: commentEnd } = comments[i];
        if (commentStart == null || commentEnd == null || commentEnd > start) {
            continue;
        }
        const gap = code.slice(commentEnd, start);
        if (gap.trim() !== '') {
            break;
        }
        start = commentStart;
    }
    return start;
}

/**
 * Start of the comments directly in front of the outermost paren around a node,
 * as in `/* @__PURE__ *\/ (make())`, or undefined when there are none. Bundlers
 * honor an annotation there too.
 */
function getParenthesizedCommentStart(code: string, node: BabelTypes.Node): number | undefined {
    const parenStart = node.extra?.parenStart;
    if (typeof parenStart !== 'number') {
        return undefined;
    }
    const start = getStartWithLeadingComments(code, node, parenStart);
    return start < parenStart ? start : undefined;
}

/**
 * Where the block prefix of an arrow expression body goes. The wrapper parens
 * around the body are removed, so comments in front of them end up directly in
 * front of the body.
 */
function getExpressionBodyPrefixStart(code: string, body: BabelTypes.Node): number {
    const parenthesizedCommentStart = getParenthesizedCommentStart(code, body);
    return parenthesizedCommentStart ?? getStartWithLeadingComments(code, body, body.start!);
}

/**
 * Range of a return argument that instrumentation assigns to `$dd_rvN`, including
 * the comments directly in front of it. When the comments sit in front of the
 * parens around the argument, the range covers the parens too, so the assignment
 * still holds the same value.
 */
function getReturnArgumentRange(
    code: string,
    argument: BabelTypes.Node,
    statementEnd: number,
): { start: number; end: number } {
    const argumentStart = argument.start!;
    const argumentEnd = argument.end!;
    const parenStart = argument.extra?.parenStart;
    const parenthesizedCommentStart = getParenthesizedCommentStart(code, argument);
    if (parenthesizedCommentStart != null && typeof parenStart === 'number') {
        const openingParens = getLeadingWrapperParens(code, parenStart, argumentStart);
        const closingParens = getTrailingWrapperParens(code, argumentEnd, statementEnd);
        const outermostClosingParen = closingParens[openingParens.length - 1];
        if (outermostClosingParen != null) {
            return { start: parenthesizedCommentStart, end: outermostClosingParen + 1 };
        }
    }

    const start = getStartWithLeadingComments(code, argument, argumentStart);
    return { start, end: argumentEnd };
}

/**
 * Lightweight control-flow check: does this statement list guarantee a return
 * on every path? Handles direct returns and exhaustive if/else branches.
 * Conservatively returns false for loops, switch, try/catch, etc.
 */
function alwaysReturns(statements: BabelTypes.Statement[], typesModule: BabelTypesModule): boolean {
    if (statements.length === 0) {
        return false;
    }
    const last = statements[statements.length - 1];

    if (typesModule.isReturnStatement(last)) {
        return true;
    }

    if (typesModule.isIfStatement(last) && last.alternate) {
        const consequent = typesModule.isBlockStatement(last.consequent)
            ? last.consequent.body
            : [last.consequent];
        const alternate = typesModule.isBlockStatement(last.alternate)
            ? last.alternate.body
            : [last.alternate];
        return alwaysReturns(consequent, typesModule) && alwaysReturns(alternate, typesModule);
    }

    return false;
}

function getFunctionKind(node: BabelTypes.Function, typesModule: BabelTypesModule): FunctionKind {
    if (typesModule.isFunctionDeclaration(node)) {
        return 'functionDeclaration';
    }
    if (typesModule.isArrowFunctionExpression(node)) {
        return 'arrowFunction';
    }
    if (typesModule.isObjectMethod(node)) {
        return 'objectMethod';
    }
    if (typesModule.isClassPrivateMethod(node)) {
        return 'classPrivateMethod';
    }
    if (typesModule.isClassMethod(node)) {
        return 'classMethod';
    }
    return 'functionExpression';
}

export function containsUnsupportedImports(code: string): boolean {
    return /['"][^'"]*(?:@css-module:|\?worker\b|\?sprite\b|dynamic!)[^'"]*['"]/.test(code);
}

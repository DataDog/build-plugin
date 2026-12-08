// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { CallExpression, Node, Program } from 'estree';

import { BACKEND_FILE_RE } from '../../constants';
import { literalProperties } from '../../parameters/extract-parameters';
import type { JsonValue, ScheduleTrigger, TriggerConfig } from '../types';

import { getModuleVariable, type ModuleScopeAnalysis } from './module-scope';
import { parentsOf } from './walk-ast';

export const TRIGGERS_MODULE = '@datadog/apps-backend/triggers';
const WITH_TRIGGERS = 'withTriggers';
const CONFIG_KEYS = new Set(['triggers', 'args']);
const SCHEDULE_KEYS = new Set(['rruleExpression', 'overlapBehavior']);

type JsonObject = { [key: string]: JsonValue };

const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function describeNode(node: Node): string {
    if (node.type === 'Identifier') {
        return `identifier "${node.name}"`;
    }
    if (node.type === 'TemplateLiteral') {
        return 'template literal with expressions';
    }
    return node.type;
}

function jsonLiteral(node: Node, where: string): JsonValue {
    if (node.type === 'Literal') {
        const { value } = node;
        if (
            value === null ||
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean'
        ) {
            return value;
        }
    } else if (
        node.type === 'UnaryExpression' &&
        node.operator === '-' &&
        node.argument.type === 'Literal' &&
        typeof node.argument.value === 'number'
    ) {
        return -node.argument.value;
    } else if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
        return node.quasis.map((quasi) => quasi.value.cooked ?? '').join('');
    } else if (node.type === 'ArrayExpression') {
        return node.elements.map((element) => {
            if (element === null) {
                throw new Error(`${where}: array holes are not supported.`);
            }
            return jsonLiteral(element, where);
        });
    } else if (node.type === 'ObjectExpression') {
        const entries = literalProperties(node, () => where).map(
            ([key, value]): [string, JsonValue] => [key, jsonLiteral(value, where)],
        );
        return Object.fromEntries(entries);
    }
    throw new Error(
        `${where}: ${describeNode(node)} is not a literal. Write the config with only strings, numbers, booleans, null, arrays, and objects.`,
    );
}

function rejectUnknownKeys(value: JsonObject, allowed: Set<string>, where: string): void {
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
            throw new Error(`${where}: unknown field "${key}".`);
        }
    }
}

/** Checks the shape the server accepts; rrule semantics and the 5-minute floor are left to it. */
export function validateTriggerConfig(config: JsonValue, where: string): TriggerConfig {
    if (!isJsonObject(config)) {
        throw new Error(`${where}: must be an object literal.`);
    }
    rejectUnknownKeys(config, CONFIG_KEYS, where);
    const { triggers, args } = config;
    if (!Array.isArray(triggers) || triggers.length === 0) {
        throw new Error(`${where}: triggers must be a non-empty array.`);
    }
    if (triggers.length > 1) {
        throw new Error(`${where}: only one trigger per function is supported.`);
    }
    const [trigger] = triggers;
    if (!isJsonObject(trigger)) {
        throw new Error(`${where}: triggers[0] must be an object.`);
    }
    if ('startStepNames' in trigger) {
        throw new Error(`${where}: triggers[0].startStepNames is set by Datadog; remove it.`);
    }
    for (const key of Object.keys(trigger)) {
        if (key !== 'scheduleTrigger') {
            throw new Error(
                `${where}: triggers[0] must be a scheduleTrigger; "${key}" is not supported.`,
            );
        }
    }
    const schedule = trigger.scheduleTrigger;
    if (!isJsonObject(schedule)) {
        throw new Error(`${where}: triggers[0].scheduleTrigger must be an object.`);
    }
    rejectUnknownKeys(schedule, SCHEDULE_KEYS, `${where} triggers[0].scheduleTrigger`);
    const { rruleExpression, overlapBehavior } = schedule;
    if (typeof rruleExpression !== 'string' || rruleExpression.length === 0) {
        throw new Error(
            `${where}: triggers[0].scheduleTrigger.rruleExpression must be a non-empty string.`,
        );
    }
    let scheduleTrigger: ScheduleTrigger['scheduleTrigger'] = { rruleExpression };
    if (overlapBehavior !== undefined) {
        if (overlapBehavior !== 'EXCLUSIVE_RUN' && overlapBehavior !== 'OVERLAP_ALLOWED') {
            throw new Error(
                `${where}: triggers[0].scheduleTrigger.overlapBehavior must be 'EXCLUSIVE_RUN' or 'OVERLAP_ALLOWED'.`,
            );
        }
        scheduleTrigger = { rruleExpression, overlapBehavior };
    }
    if (args !== undefined && !isJsonObject(args)) {
        throw new Error(`${where}: args must be an object.`);
    }
    return { triggers: [{ scheduleTrigger }], ...(args === undefined ? {} : { args }) };
}

/**
 * Reads every `export const name = withTriggers(fn, {...})` in one compiled backend module, keyed
 * by export name. The call is found through the binding imported from `TRIGGERS_MODULE`, and every
 * other use of it fails the build: a schedule the build can't read must never be silently dropped.
 */
export function extractTriggerConfigs(
    program: Program,
    scope: ModuleScopeAnalysis,
    filePath: string,
): Map<string, TriggerConfig> {
    const unsupported = (use: string) =>
        new Error(
            `${WITH_TRIGGERS}() in ${filePath}: ${use} is not supported. Write "export const name = ${WITH_TRIGGERS}(async function name(args) { … }, { triggers: [...] })".`,
        );

    const functionNames = new Set<string>();
    const namespaceNames = new Set<string>();
    for (const node of program.body) {
        if (node.type !== 'ImportDeclaration' || node.source.value !== TRIGGERS_MODULE) {
            continue;
        }
        for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportNamespaceSpecifier') {
                namespaceNames.add(specifier.local.name);
            } else if (
                specifier.type === 'ImportSpecifier' &&
                specifier.imported.type === 'Identifier' &&
                specifier.imported.name === WITH_TRIGGERS
            ) {
                functionNames.add(specifier.local.name);
            }
        }
    }
    const configs = new Map<string, TriggerConfig>();
    if (functionNames.size === 0 && namespaceNames.size === 0) {
        return configs;
    }

    const parents = parentsOf(program);
    const calls: CallExpression[] = [];
    const callOf = (callee: Node): CallExpression => {
        const call = parents.get(callee);
        if (call?.type !== 'CallExpression' || call.callee !== callee) {
            throw unsupported('using the function other than by calling it');
        }
        return call;
    };
    for (const name of [...functionNames, ...namespaceNames]) {
        const variable = getModuleVariable(name, scope);
        for (const reference of variable?.references ?? []) {
            const identifier: Node = reference.identifier;
            if (functionNames.has(name)) {
                calls.push(callOf(identifier));
                continue;
            }
            const member = parents.get(identifier);
            if (
                member?.type === 'MemberExpression' &&
                member.object === identifier &&
                !member.computed &&
                member.property.type === 'Identifier' &&
                member.property.name === WITH_TRIGGERS
            ) {
                calls.push(callOf(member));
            } else {
                throw unsupported(`using the namespace other than to call ${WITH_TRIGGERS} on it`);
            }
        }
    }

    for (const call of calls) {
        const declarator = parents.get(call);
        const declaration = declarator && parents.get(declarator);
        if (
            declarator?.type !== 'VariableDeclarator' ||
            declarator.init !== call ||
            declarator.id.type !== 'Identifier' ||
            declaration?.type !== 'VariableDeclaration' ||
            declaration.kind !== 'const' ||
            parents.get(declaration)?.type !== 'ExportNamedDeclaration'
        ) {
            throw unsupported('calling it anywhere but as the value of an exported const');
        }
        const exportName = declarator.id.name;
        const where = `${WITH_TRIGGERS}() config of "${exportName}" in ${filePath}`;
        const [, config] = call.arguments;
        if (call.arguments.length !== 2 || config.type === 'SpreadElement') {
            throw new Error(`${where}: pass exactly a function and one config literal.`);
        }
        const value = jsonLiteral(config, where);
        const triggerConfig = validateTriggerConfig(value, where);
        configs.set(exportName, triggerConfig);
    }
    return configs;
}

/**
 * Configs are only read from the `.backend.*` file that exports the function, so a backend build
 * fails when any other module it bundles imports or re-exports the triggers module.
 */
export function rejectTriggersOutsideBackendFile(program: Program, filePath: string): void {
    if (BACKEND_FILE_RE.test(filePath)) {
        return;
    }
    const usesTriggers = program.body.some(
        (node) =>
            (node.type === 'ImportDeclaration' ||
                node.type === 'ExportNamedDeclaration' ||
                node.type === 'ExportAllDeclaration') &&
            node.source?.value === TRIGGERS_MODULE,
    );
    if (usesTriggers) {
        throw new Error(
            `${WITH_TRIGGERS}() in ${filePath}: call it in the .backend file that exports the function. The build only reads configs there, so this schedule would be dropped.`,
        );
    }
}

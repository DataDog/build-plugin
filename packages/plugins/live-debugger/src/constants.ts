// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { PluginName } from '@dd/core/types';

export const CONFIG_KEY = 'liveDebugger' as const;
export const PLUGIN_NAME: PluginName = 'datadog-live-debugger-plugin' as const;

// Skip instrumentation comment
export const SKIP_INSTRUMENTATION_COMMENT = '@dd-no-instrumentation';

// Runtime global that instrumented functions call when they throw.
// The symbol table relies on it marking the end of every instrumented function's body.
export const LIVE_DEBUGGER_THROW_FUNCTION = '$dd_throw';

// Function IDs are `<repository-relative path>;<qualified function name>`.
export const FUNCTION_ID_SEPARATOR = ';';
// Separates a function's name from the name of the function or class that contains it.
export const SCOPE_SEPARATOR = '/';
// Separates the name of a method or class property from the name of its class.
export const CLASS_MEMBER_SEPARATOR = '.';
// Starts the suffix that tells apart functions with the same qualified name in a module.
export const DUPLICATE_SUFFIX_SEPARATOR = '#';
// Function name used in the IDs of anonymous functions.
export const ANONYMOUS_FUNCTION_NAME = '<anonymous>';

// Path where an opt-in debug dump of the symbol table is written.
export const SYMBOL_TABLE_PATH_ENV = 'DD_LIVE_DEBUGGER_SYMBOLS_PATH';

// Intake that the symbol table is uploaded to.
export const SYMBOL_TABLE_INTAKE_SUBDOMAIN = 'debugger-intake';
export const SYMBOL_TABLE_INTAKE_PATH = 'api/v2/debugger';
// Keep each compressed symbol table file at or below 1 MiB.
export const SYMBOL_TABLE_MAX_PART_BYTES = 1024 * 1024;

export const DEFAULT_FILE_EXTENSIONS = [
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.mjs',
    '.cjs',
    '.mts',
    '.cts',
] as const;

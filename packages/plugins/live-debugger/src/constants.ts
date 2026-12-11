// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { PluginName } from '@dd/core/types';

export const CONFIG_KEY = 'liveDebugger' as const;
export const PLUGIN_NAME: PluginName = 'datadog-live-debugger-plugin' as const;

// Skip instrumentation comment
export const SKIP_INSTRUMENTATION_COMMENT = '@dd-no-instrumentation';

// Method on the per-invocation handle that instrumented functions call when they throw, unless
// they were built with Exception Replay, whose catch proxy reports the exception instead. The
// symbol table relies on one of the two marking the end of every instrumented function's body.
export const LIVE_DEBUGGER_THROW_METHOD = '$ddt';

// The instrumented code identifies each function by a hash of its readable ID: 12 valid JS
// identifier characters (`[A-Za-z$][A-Za-z0-9_$]{11}`), ~71.7 bits, used directly as a property
// name on the probe registry and catch proxy without string literals.
export const FUNCTION_ID_HASH_LENGTH = 12;
// Key under which each module keeps the readable IDs of its function IDs, where the bundler caches
// it with the module's code: webpack's and Rspack's `buildInfo`, Rollup's and Vite's `meta`.
export const READABLE_FUNCTION_IDS_KEY = 'datadogLiveDebuggerReadableIds';

// Readable function IDs are `<repository-relative path>;<qualified function name>`.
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
// The intake accepts up to 50 MiB per request. Keep room for the request's event part.
export const SYMBOL_TABLE_MAX_PART_BYTES = 50 * 1024 * 1024 - 64 * 1024;

// The defaults are frozen because consumers can reach them through `helpers`,
// and they're shared by every build in the process.
export const DEFAULT_EXCLUDE: readonly (string | RegExp)[] = Object.freeze([
    /\/node_modules\//,
    /\.min\.js$/,
    /\/pyodide-lib\//, // Bundled third-party Pyodide library
    /^vite\//, // Vite internal modules
    /\0/, // Virtual modules (Rollup/Vite convention)
    /commonjsHelpers\.js$/, // Rollup commonjs helpers
    /__vite-browser-external/, // Vite browser externals
    /@datadog\/browser-/, // Datadog browser SDK packages (when npm linked)
    /browser-sdk\/packages\//, // Datadog browser SDK source files
]);

export const DEFAULT_FILE_EXTENSIONS: readonly string[] = Object.freeze([
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.mjs',
    '.cjs',
    '.mts',
    '.cts',
]);

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export const PLUGIN_NAME = 'datadog-rum-react-plugin' as const;

// Runtime contract with `@datadog/browser-rum-react`, defined by the snippet injected at the top
// of the chunks that load with the page (see runtime.ts).
export const REACT_RUNTIME_GLOBAL = '$dd_rc';
// Version of the runtime the snippet defines (`$dd_rc.v`). 5 adds `signals`, read by the SDK.
export const REACT_RUNTIME_VERSION = 5;
// Bump it whenever instrumented code calls a method older runtimes lack: modules use the
// runtime on the page from this version on, and the no-op fallback otherwise.
export const REACT_MODULE_RUNTIME_VERSION = 4;
export const REACT_BUILD_GLOBAL = '__DD_REACT__';
// Module-local alias of `$dd_rc`, with a no-op fallback so instrumented code runs when the runtime
// is missing (for example in a foreign realm) or older (defined first by another build on the
// page). ES modules import it from the runtime module; scripts declare it inline.
export const RUNTIME_ALIAS = '$dd_m';
// The module every instrumented ES module imports its alias from, evaluated once per page.
export const RUNTIME_MODULE_ID = 'virtual:datadog-rum-react-runtime';
export const RESOLVED_RUNTIME_MODULE_ID = `\0${RUNTIME_MODULE_ID}`;
// Variables the prologues declare in instrumented function bodies.
export const CONTEXT_VAR = '$dd_c';
export const TOKEN_VAR = '$dd_p';
export const AWAIT_TEMP_VAR = '$dd_t';
export const ERROR_VAR = '$dd_e';

export const CATALOGUE_SCHEMA_VERSION = 1;
export const RANGES_SCHEMA_VERSION = 1;
export const COMPONENT_ID_LENGTH = 8;
export const BUILD_ID_LENGTH = 16;

// Stamp flags, read by the SDK.
export const STAMP_FLAG_PAGE = 1;
// The component comes from another package than the app's, such as a design system.
export const STAMP_FLAG_LIBRARY = 2;

// Kinds the transform passes to an inner prologue (`$dd_m.i(id, hookId, kind)`), timed by the
// runtime once prologue signals are enabled. Older runtimes ignore the argument.
export const PROLOGUE_KIND_PASSIVE_EFFECT = 1;
// `useLayoutEffect`, `useInsertionEffect`, and class `componentDidMount` / `componentDidUpdate`.
export const PROLOGUE_KIND_LAYOUT_EFFECT = 2;
// A class component's `render` method, timed as its body.
export const PROLOGUE_KIND_CLASS_RENDER = 3;

// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export const PLUGIN_NAME = 'datadog-rum-react-plugin' as const;

// Runtime contract with `@datadog/browser-rum-react`, defined by the snippet injected at the top
// of every chunk (see runtime.ts).
export const REACT_RUNTIME_GLOBAL = '$dd_rc';
export const REACT_BUILD_GLOBAL = '__DD_REACT__';
// Module-local alias of `$dd_rc.s`, declared once per transformed module.
export const STAMP_ALIAS = '$dd_s';

export const CATALOGUE_SCHEMA_VERSION = 1;
export const COMPONENT_ID_LENGTH = 8;
export const BUILD_ID_LENGTH = 16;

// Stamp flags, read by the SDK.
export const STAMP_FLAG_PAGE = 1;

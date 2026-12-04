// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

// Has side effects, so it is kept while its unused re-export is tree-shaken.
console.log('mixed');

export { used } from './used';
export { unused } from './unused';

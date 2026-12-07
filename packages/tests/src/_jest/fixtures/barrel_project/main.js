// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { a } from './lib';

console.log(a());

import('./lazy').then((module) => {
    console.log(module.lazy());
});

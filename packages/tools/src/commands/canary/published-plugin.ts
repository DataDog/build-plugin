// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { mkdir, rm } from '@dd/core/helpers/fs';
import os from 'os';
import path from 'path';

import { assertJavaScriptSyntax } from './assertions/javascript';
import { assertLiveDebuggerArtifacts } from './assertions/live-debugger';
import { getTargetCommandEnvironment } from './environment';
import type { JsonObject } from './files';
import { isJsonObject, readJsonObject } from './files';
import { CanaryCommandError, runCheckedCommand } from './runner';
import type { CanaryVariant, CommandSpec, TargetSetupContext } from './types';

const PUBLISHED_PACKAGES_DIRECTORY = 'packages/published';
const PACKAGE_SCOPE = '@datadog/';
const LIVE_DEBUGGER_PEER_DEPENDENCIES = ['@babel/parser', '@babel/traverse', '@babel/types'];

// The variables that switch Live Debugger settings in the plugin options a
// target's canary build passes.
export const LIVE_DEBUGGER_ENV = 'BUILD_PLUGIN_LIVE_DEBUGGER';
export const NAMED_ONLY_ENV = 'BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY';

export const getPeerDependencySpecifiers = (
    packageJson: JsonObject,
    packageName: string,
): string[] => {
    const peerDependencies = packageJson.peerDependencies;
    if (!isJsonObject(peerDependencies)) {
        throw new CanaryCommandError(`${packageName} does not declare peer dependencies.`);
    }

    return LIVE_DEBUGGER_PEER_DEPENDENCIES.map((name) => {
        const range = peerDependencies[name];
        if (typeof range !== 'string') {
            throw new CanaryCommandError(
                `${packageName} does not declare a peer dependency on ${name}.`,
            );
        }
        return `${name}@${range}`;
    });
};

export const hasDependency = (packageJson: JsonObject, name: string): boolean => {
    return ['dependencies', 'devDependencies'].some((field) => {
        const dependencies = packageJson[field];
        return isJsonObject(dependencies) && name in dependencies;
    });
};

// Only Live Debugger settings differ between a target's builds.
export const getLiveDebuggerBuildEnvironment = (
    variant: CanaryVariant,
): Record<string, string | undefined> => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    return {
        ...targetEnvironment,
        // Canary builds aren't usage: outside production, the plugins send no
        // "Build started" log.
        BUILD_PLUGINS_ENV: 'development',
        [LIVE_DEBUGGER_ENV]: variant === 'control' ? 'false' : 'true',
        [NAMED_ONLY_ENV]: variant === 'named-only' ? 'true' : 'false',
    };
};

// Checks the output of a target that has no validator of its own.
export const assertInstrumentedArtifacts = async (
    filePaths: string[],
    variant: CanaryVariant,
): Promise<void> => {
    await assertJavaScriptSyntax(filePaths);
    await assertLiveDebuggerArtifacts(filePaths, variant);
};

// Packs one of the local published plugins, such as @datadog/vite-plugin, and
// returns the package specifiers a target installs: the tarball and the Live
// Debugger Babel peer dependencies at their declared ranges.
export const packPublishedPlugin = async (
    { buildPluginsRoot, registerCleanup, runCommand }: TargetSetupContext,
    targetId: string,
    packageName: `${typeof PACKAGE_SCOPE}${string}`,
): Promise<string[]> => {
    const directoryName = packageName.replace(PACKAGE_SCOPE, '');
    const tmpDirectory = os.tmpdir();
    const packDirectory = path.resolve(
        tmpDirectory,
        `build-plugins-canary-${targetId}-${process.pid}-${Date.now()}`,
    );
    // A unique tarball path keeps the target's package manager from reusing a
    // cached copy from a previous run.
    const tarballPath = path.resolve(packDirectory, `datadog-${directoryName}.tgz`);

    registerCleanup({
        name: `${directoryName}-tarball`,
        run: async () => {
            await rm(packDirectory);
        },
    });
    await mkdir(packDirectory);

    // Packing applies publishConfig, so the target resolves the built files
    // without modifying the build-plugins checkout.
    const packSpec: CommandSpec = {
        command: 'yarn',
        args: ['workspace', packageName, 'pack', '--out', tarballPath],
        cwd: buildPluginsRoot,
        label: `pack ${packageName}`,
    };
    await runCheckedCommand(runCommand, packSpec);

    const packageJsonPath = path.resolve(
        buildPluginsRoot,
        PUBLISHED_PACKAGES_DIRECTORY,
        directoryName,
        'package.json',
    );
    const packageJson = await readJsonObject(packageJsonPath);
    const peerDependencies = getPeerDependencySpecifiers(packageJson, packageName);
    return [`${packageName}@file:${tarballPath}`, ...peerDependencies];
};

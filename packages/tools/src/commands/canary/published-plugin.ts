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

// Variables that the canary configs read to switch Live Debugger settings.
export const LIVE_DEBUGGER_ENV = 'BUILD_PLUGIN_LIVE_DEBUGGER';
export const NAMED_ONLY_ENV = 'BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY';

const LIVE_DEBUGGER_PEER_DEPENDENCIES = ['@babel/parser', '@babel/traverse', '@babel/types'];

// A published bundler plugin that targets install from a packed tarball.
export type PublishedPlugin = {
    name: string;
    // Relative to the build-plugins root.
    directory: string;
};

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
export const getBuildEnvironment = (variant: CanaryVariant): Record<string, string | undefined> => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    return {
        ...targetEnvironment,
        [LIVE_DEBUGGER_ENV]: variant === 'control' ? 'false' : 'true',
        [NAMED_ONLY_ENV]: variant === 'named-only' ? 'true' : 'false',
    };
};

// For targets without their own output validator.
export const assertBundleArtifacts = async (
    filePaths: string[],
    variant: CanaryVariant,
): Promise<void> => {
    await assertJavaScriptSyntax(filePaths);
    await assertLiveDebuggerArtifacts(filePaths, variant);
};

// Packs a local published plugin and returns the package specifiers a target
// installs: the tarball and the Live Debugger Babel peer dependencies at their
// declared ranges.
export const packPublishedPlugin = async (
    { buildPluginsRoot, registerCleanup, runCommand }: TargetSetupContext,
    targetId: string,
    plugin: PublishedPlugin,
): Promise<string[]> => {
    const tmpDirectory = os.tmpdir();
    const packDirectory = path.resolve(
        tmpDirectory,
        `build-plugins-canary-${targetId}-${process.pid}-${Date.now()}`,
    );
    // A unique tarball path keeps the target's package manager from reusing a
    // cached copy from a previous run.
    const directoryName = path.basename(plugin.directory);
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
        args: ['workspace', plugin.name, 'pack', '--out', tarballPath],
        cwd: buildPluginsRoot,
        label: `pack ${plugin.name}`,
    };
    await runCheckedCommand(runCommand, packSpec);

    const packageJsonPath = path.resolve(buildPluginsRoot, plugin.directory, 'package.json');
    const packageJson = await readJsonObject(packageJsonPath);
    const peerDependencies = getPeerDependencySpecifiers(packageJson, plugin.name);
    return [`${plugin.name}@file:${tarballPath}`, ...peerDependencies];
};

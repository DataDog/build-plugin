// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, readFile, rm } from '@dd/core/helpers/fs';
import { ROOT } from '@dd/tools/constants';
import path from 'path';

import { assertLiveDebuggerBuildOutput } from '../assertions/live-debugger';
import { getTargetCommandEnvironment } from '../environment';
import {
    ESBUILD_OUTPUT_ROOT_ENV,
    ESBUILD_PACKAGE,
    getCanaryEsbuildModule,
    importCanaryEsbuildModule,
} from '../esbuild-plugin';
import { readFiles, readJsonObject, restoreSnapshots } from '../files';
import {
    assertInstrumentedArtifacts,
    getLiveDebuggerBuildEnvironment,
    hasDependency,
    packPublishedPlugin,
} from '../published-plugin';
import { CanaryCommandError, runCheckedCommand } from '../runner';
import type {
    ArtifactSpec,
    CanaryPhase,
    CanaryTarget,
    CanaryVariant,
    CommandSpec,
    TargetSetupContext,
} from '../types';

const TARGET_ID = 'xterm';
const XTERM_PACKAGE_NAME = '@xterm/xterm';
const XTERM_PACKAGE_JSON = 'package.json';
const XTERM_LOCKFILE = 'package-lock.json';
const XTERM_DEPENDENCIES = 'node_modules';
// xterm.js's esbuild-package script runs this script once for xterm.js and once
// for each addon.
const BUILD_SCRIPT = 'bin/esbuild.mjs';
// Next to the build script, so that the script imports it by a relative path
// and it resolves the Datadog plugin from xterm.js's dependencies.
const CANARY_MODULE = 'bin/esbuild.live-debugger-canary.mjs';
const CANARY_MODULE_SPECIFIER = './esbuild.live-debugger-canary.mjs';
// xterm.js's .gitignore covers build/.
const CANARY_OUTPUT_DIRECTORY = 'build/live-debugger-canary';
// The ES module bundles are .mjs files, and the CommonJS modules .js files. The
// canary checks every output, so xterm.js's sizes include the CommonJS modules
// of its sources and tests, not only the bundles it ships.
const JAVASCRIPT_PATTERNS = ['**/*.js', '**/*.mjs'];
const PHASE_ID = 'package';
const NPM_FLAGS = ['--no-audit', '--no-fund'];

const getOutputRoot = (root: string, variant: CanaryVariant): string => {
    return path.resolve(root, CANARY_OUTPUT_DIRECTORY, PHASE_ID, variant);
};

const getArtifactSpec = (root: string, variant: CanaryVariant): ArtifactSpec => {
    const outputRoot = getOutputRoot(root, variant);
    return {
        roots: [outputRoot],
        patterns: JAVASCRIPT_PATTERNS,
    };
};

// xterm.js's production esbuild build: the minified ES module bundles of
// xterm.js and each addon, and the CommonJS modules of their sources and tests.
// esbuild compiles their TypeScript itself, so Live Debugger instruments it as
// written, namespaces and enums included.
const getBuildCommand = (root: string, variant: CanaryVariant): CommandSpec => {
    return {
        command: 'npm',
        args: ['run', 'esbuild-package'],
        cwd: root,
        env: {
            ...getLiveDebuggerBuildEnvironment(variant),
            [ESBUILD_OUTPUT_ROOT_ENV]: getOutputRoot(root, variant),
        },
        label: `${PHASE_ID} ${variant} build`,
    };
};

export const createXtermPhase = (): CanaryPhase => {
    return {
        id: PHASE_ID,
        buildTool: 'esbuild',
        localPackages: [ESBUILD_PACKAGE],
        getArtifactSpec,
        getBuildCommand,
        assertBuildOutput: assertLiveDebuggerBuildOutput,
        assertArtifacts: assertInstrumentedArtifacts,
    };
};

const getInstallSpec = (root: string, label: string): CommandSpec => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    return {
        command: 'npm',
        args: ['ci', ...NPM_FLAGS],
        cwd: root,
        env: targetEnvironment,
        label,
    };
};

const installXterm = async ({ root, runCommand }: TargetSetupContext): Promise<void> => {
    const installSpec = getInstallSpec(root, 'install xterm.js dependencies');
    await runCheckedCommand(runCommand, installSpec);
};

const preflightXterm = async ({ root }: TargetSetupContext): Promise<void> => {
    const packageJsonPath = path.resolve(root, XTERM_PACKAGE_JSON);
    const buildScriptPath = path.resolve(root, BUILD_SCRIPT);
    const packageJson = existsSync(packageJsonPath)
        ? await readJsonObject(packageJsonPath)
        : undefined;
    if (packageJson?.name !== XTERM_PACKAGE_NAME || !existsSync(buildScriptPath)) {
        throw new CanaryCommandError(
            `${root} does not look like an xterm.js checkout. Pass its path with --root.`,
        );
    }

    const dependenciesPath = path.resolve(root, XTERM_DEPENDENCIES);
    if (!existsSync(dependenciesPath)) {
        throw new CanaryCommandError(
            'xterm.js dependencies are not installed. Run "npm ci" in its checkout first, or pass --install.',
        );
    }

    if (hasDependency(packageJson, ESBUILD_PACKAGE)) {
        throw new CanaryCommandError(
            `xterm.js already depends on ${ESBUILD_PACKAGE}. Remove it before running the canary.`,
        );
    }

    const canaryModulePath = path.resolve(root, CANARY_MODULE);
    if (existsSync(canaryModulePath)) {
        throw new CanaryCommandError(
            `${canaryModulePath} already exists. Remove it before running the canary.`,
        );
    }

    // Fail before setup changes anything if the build script no longer has the
    // expected shape.
    const buildScript = await readFile(buildScriptPath);
    importCanaryEsbuildModule(buildScript, BUILD_SCRIPT, CANARY_MODULE_SPECIFIER);
};

const setupXterm = async (context: TargetSetupContext): Promise<void> => {
    const { registerCleanup, root, runCommand } = context;
    const packageJsonPath = path.resolve(root, XTERM_PACKAGE_JSON);
    const lockfilePath = path.resolve(root, XTERM_LOCKFILE);
    const dependencySnapshots = await readFiles([packageJsonPath, lockfilePath]);
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    const packageSpecifiers = await packPublishedPlugin(context, TARGET_ID, ESBUILD_PACKAGE);

    registerCleanup({
        name: 'xterm-dependencies',
        run: async () => {
            await restoreSnapshots(dependencySnapshots);
            const installSpec = getInstallSpec(root, 'restore xterm.js dependency state');
            await runCheckedCommand(runCommand, installSpec);
        },
    });

    const addSpec: CommandSpec = {
        command: 'npm',
        args: ['install', '--save-dev', ...NPM_FLAGS, ...packageSpecifiers],
        cwd: root,
        env: targetEnvironment,
        label: `install local ${ESBUILD_PACKAGE} into xterm.js`,
    };
    await runCheckedCommand(runCommand, addSpec);

    const buildScriptPath = path.resolve(root, BUILD_SCRIPT);
    const canaryModulePath = path.resolve(root, CANARY_MODULE);
    const buildScript = await readFile(buildScriptPath);
    const scriptSnapshots = new Map([[buildScriptPath, buildScript]]);
    registerCleanup({
        name: 'xterm-build-script',
        run: async () => {
            await rm(canaryModulePath);
            await restoreSnapshots(scriptSnapshots);
        },
    });

    const patchedScript = importCanaryEsbuildModule(
        buildScript,
        BUILD_SCRIPT,
        CANARY_MODULE_SPECIFIER,
    );
    const canaryModule = getCanaryEsbuildModule(root);
    await outputFile(canaryModulePath, `${canaryModule}\n`);
    await outputFile(buildScriptPath, patchedScript);

    // esbuild doesn't empty its output directories, so output left by an
    // earlier run would be measured with this run's.
    const outputDirectory = path.resolve(root, CANARY_OUTPUT_DIRECTORY);
    await rm(outputDirectory);
};

export const xtermTarget: CanaryTarget = {
    id: TARGET_ID,
    repository: {
        name: 'xtermjs/xterm.js',
        branch: 'master',
    },
    // xterm.js declares no packageManager, and its own CI installs with npm.
    packageManager: 'npm',
    getDefaultRoot: () => path.resolve(ROOT, '../xterm.js'),
    getPhases: () => [createXtermPhase()],
    install: installXterm,
    preflight: preflightXterm,
    setup: setupXterm,
};

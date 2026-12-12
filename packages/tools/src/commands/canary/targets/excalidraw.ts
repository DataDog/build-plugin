// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, readFile, rm } from '@dd/core/helpers/fs';
import { ROOT } from '@dd/tools/constants';
import path from 'path';

import type { LiveDebuggerExpectations } from '../assertions/live-debugger';
import {
    assertLiveDebuggerBuildOutput,
    assertLiveDebuggerSymbols,
} from '../assertions/live-debugger';
import { getTargetCommandEnvironment } from '../environment';
import { readFiles, readJsonObject, restoreSnapshots } from '../files';
import { CanaryCommandError, runCheckedCommand } from '../runner';
import { BLOCK_EXTERNAL_HOSTS_FLAG } from '../runtime';
import type {
    ArtifactSpec,
    CanaryPhase,
    CanaryTarget,
    CanaryVariant,
    CommandSpec,
    InstrumentedVariant,
    RuntimeSpec,
    TargetSetupContext,
} from '../types';
import {
    assertViteArtifacts,
    getCanaryViteConfig,
    getViteBuildEnvironment,
    hasDependency,
    packVitePlugin,
    VITE_PACKAGE,
} from '../vite-plugin';

const TARGET_ID = 'excalidraw';
const EXCALIDRAW_PACKAGE_NAME = 'excalidraw-monorepo';
const EXCALIDRAW_PACKAGE_JSON = 'package.json';
const EXCALIDRAW_LOCKFILE = 'pnpm-lock.yaml';
// When pnpm saves new dependencies, it can also update settings in the workspace
// file, such as catalogs, so cleanup restores it with the lockfile.
const EXCALIDRAW_WORKSPACE = 'pnpm-workspace.yaml';
const EXCALIDRAW_DEPENDENCIES = 'node_modules';
const APP_DIRECTORY = 'excalidraw-app';
const APP_CONFIG = 'vite.config.mts';
const CANARY_CONFIG = 'vite.config.live-debugger-canary.mjs';
const CANARY_OUTPUT_DIRECTORY = 'build/live-debugger-canary';
const JAVASCRIPT_PATTERNS = ['**/*.js'];
const PHASE_ID = 'app';

// Excalidraw's Vite config emits source maps.
const LIVE_DEBUGGER_EXPECTATIONS: LiveDebuggerExpectations = {
    exceptionReplay: false,
    sourceMaps: true,
};

// Live Debugger instrumentation pushes the main chunk past the app's service-worker
// precache limit, which vite-plugin-pwa reports as a build error. Downgrading it to a
// warning in both variants keeps the comparison running; the oversized chunk is left
// out of the precache manifest instead.
const PWA_PLUGIN_CALL = 'VitePWA({';
const PWA_PLUGIN_CALL_WITH_SIZE_WARNING =
    'VitePWA({ showMaximumFileSizeToCacheInBytesWarning: true,';

// The base config is imported through its .mjs specifier: Vite's config bundler and
// TypeScript both resolve it to vite.config.mts, while a literal .mts specifier fails
// the type check that Excalidraw runs during its build.
const BASE_CONFIG_SPECIFIER = './vite.config.mjs';

export const allowOversizedPrecacheAssets = (config: string): string => {
    const occurrences = config.split(PWA_PLUGIN_CALL).length - 1;
    if (occurrences !== 1) {
        throw new CanaryCommandError(
            `Expected one "${PWA_PLUGIN_CALL}" call in ${APP_CONFIG}, found ${occurrences}. Update the Excalidraw canary target.`,
        );
    }
    return config.replace(PWA_PLUGIN_CALL, PWA_PLUGIN_CALL_WITH_SIZE_WARNING);
};

const getOutputDirectory = (variant: CanaryVariant): string => {
    return `${CANARY_OUTPUT_DIRECTORY}/${PHASE_ID}/${variant}`;
};

const getOutputRoot = (root: string, variant: CanaryVariant): string => {
    const outputDirectory = getOutputDirectory(variant);
    return path.resolve(root, APP_DIRECTORY, outputDirectory);
};

// Next to the variant's output directory.
const getSymbolsPath = (root: string, variant: InstrumentedVariant): string => {
    return path.resolve(
        root,
        APP_DIRECTORY,
        CANARY_OUTPUT_DIRECTORY,
        PHASE_ID,
        `${variant}-symbols.json`,
    );
};

const getArtifactSpec = (root: string, variant: CanaryVariant): ArtifactSpec => {
    const outputRoot = getOutputRoot(root, variant);
    return {
        roots: [outputRoot],
        patterns: JAVASCRIPT_PATTERNS,
    };
};

// The app's start page with an empty scene, which shows the welcome screen.
// excalidraw.com caches its fonts for a year too. The page's fonts and services
// live on other hosts, which the runtime step blocks: the app falls back to
// system fonts and works offline.
const RUNTIME_SPEC: RuntimeSpec = {
    getServeRoot: getOutputRoot,
    immutablePaths: /^\/assets\/|\.woff2$/,
    pages: [
        {
            id: 'home',
            path: '/',
            readySelector: 'canvas.excalidraw__canvas.interactive',
        },
    ],
    chromeFlags: [BLOCK_EXTERNAL_HOSTS_FLAG],
};

const getBuildCommand = (root: string, variant: CanaryVariant): CommandSpec => {
    const outputDirectory = getOutputDirectory(variant);
    return {
        command: 'pnpm',
        args: [
            'build:app',
            '--config',
            CANARY_CONFIG,
            '--outDir',
            outputDirectory,
            '--emptyOutDir',
        ],
        cwd: path.resolve(root, APP_DIRECTORY),
        env: getViteBuildEnvironment(variant),
        label: `${PHASE_ID} ${variant} build`,
    };
};

export const createExcalidrawPhase = (): CanaryPhase => {
    return {
        id: PHASE_ID,
        buildTool: 'vite',
        localPackages: [VITE_PACKAGE],
        getArtifactSpec,
        getBuildCommand,
        assertBuildOutput: (result, variant) => {
            assertLiveDebuggerBuildOutput(result, variant, LIVE_DEBUGGER_EXPECTATIONS);
        },
        assertArtifacts: async (filePaths, variant) => {
            await assertViteArtifacts(filePaths, variant, LIVE_DEBUGGER_EXPECTATIONS);
        },
        getSymbolsPath,
        assertSymbols: assertLiveDebuggerSymbols,
        runtime: RUNTIME_SPEC,
    };
};

const installExcalidraw = async ({ root, runCommand }: TargetSetupContext): Promise<void> => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    const installSpec: CommandSpec = {
        command: 'pnpm',
        args: ['install', '--frozen-lockfile'],
        cwd: root,
        env: targetEnvironment,
        label: 'install Excalidraw dependencies',
    };
    await runCheckedCommand(runCommand, installSpec);
};

const preflightExcalidraw = async ({ root }: TargetSetupContext): Promise<void> => {
    const packageJsonPath = path.resolve(root, EXCALIDRAW_PACKAGE_JSON);
    const appConfigPath = path.resolve(root, APP_DIRECTORY, APP_CONFIG);
    const packageJson = existsSync(packageJsonPath)
        ? await readJsonObject(packageJsonPath)
        : undefined;
    if (packageJson?.name !== EXCALIDRAW_PACKAGE_NAME || !existsSync(appConfigPath)) {
        throw new CanaryCommandError(
            `${root} does not look like an Excalidraw checkout. Pass its path with --root.`,
        );
    }

    const dependenciesPath = path.resolve(root, EXCALIDRAW_DEPENDENCIES);
    if (!existsSync(dependenciesPath)) {
        throw new CanaryCommandError(
            'Excalidraw dependencies are not installed. Run "pnpm install --frozen-lockfile" in its checkout first, or pass --install.',
        );
    }

    if (hasDependency(packageJson, VITE_PACKAGE)) {
        throw new CanaryCommandError(
            `Excalidraw already depends on ${VITE_PACKAGE}. Remove it before running the canary.`,
        );
    }

    const canaryConfigPath = path.resolve(root, APP_DIRECTORY, CANARY_CONFIG);
    if (existsSync(canaryConfigPath)) {
        throw new CanaryCommandError(
            `${canaryConfigPath} already exists. Remove it before running the canary.`,
        );
    }

    // Fail before setup changes anything if the config no longer has the expected shape.
    const appConfig = await readFile(appConfigPath);
    allowOversizedPrecacheAssets(appConfig);
};

const setupExcalidraw = async (context: TargetSetupContext): Promise<void> => {
    const { registerCleanup, root, runCommand } = context;
    const packageJsonPath = path.resolve(root, EXCALIDRAW_PACKAGE_JSON);
    const lockfilePath = path.resolve(root, EXCALIDRAW_LOCKFILE);
    const workspacePath = path.resolve(root, EXCALIDRAW_WORKSPACE);
    const dependencySnapshots = await readFiles([packageJsonPath, lockfilePath, workspacePath]);
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    const packageSpecifiers = await packVitePlugin(context, TARGET_ID);

    registerCleanup({
        name: 'excalidraw-dependencies',
        run: async () => {
            await restoreSnapshots(dependencySnapshots);
            const installSpec: CommandSpec = {
                command: 'pnpm',
                args: ['install', '--frozen-lockfile'],
                cwd: root,
                env: targetEnvironment,
                label: 'restore Excalidraw dependency state',
            };
            await runCheckedCommand(runCommand, installSpec);
        },
    });

    // Excalidraw is a pnpm workspace, so --workspace-root adds the dependencies
    // to its root package.
    const addSpec: CommandSpec = {
        command: 'pnpm',
        args: ['add', '--save-dev', '--workspace-root', ...packageSpecifiers],
        cwd: root,
        env: targetEnvironment,
        label: `install local ${VITE_PACKAGE} into Excalidraw`,
    };
    await runCheckedCommand(runCommand, addSpec);

    const appConfigPath = path.resolve(root, APP_DIRECTORY, APP_CONFIG);
    const canaryConfigPath = path.resolve(root, APP_DIRECTORY, CANARY_CONFIG);
    const appConfig = await readFile(appConfigPath);
    const configSnapshots = new Map([[appConfigPath, appConfig]]);
    registerCleanup({
        name: 'excalidraw-config',
        run: async () => {
            await rm(canaryConfigPath);
            await restoreSnapshots(configSnapshots);
        },
    });

    const patchedConfig = allowOversizedPrecacheAssets(appConfig);
    const canaryConfig = getCanaryViteConfig(BASE_CONFIG_SPECIFIER, {
        exceptionReplay: LIVE_DEBUGGER_EXPECTATIONS.exceptionReplay,
    });
    await outputFile(appConfigPath, patchedConfig);
    await outputFile(canaryConfigPath, `${canaryConfig}\n`);
};

export const excalidrawTarget: CanaryTarget = {
    id: TARGET_ID,
    repository: {
        name: 'excalidraw/excalidraw',
        branch: 'master',
    },
    // Excalidraw only declares a minimum version in `engines.node`, so build with the
    // newest LTS release.
    nodeVersion: 'lts/*',
    getDefaultRoot: () => path.resolve(ROOT, '../excalidraw'),
    getPhases: () => [createExcalidrawPhase()],
    install: installExcalidraw,
    preflight: preflightExcalidraw,
    setup: setupExcalidraw,
};

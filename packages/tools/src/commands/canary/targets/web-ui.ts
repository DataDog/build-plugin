// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, readFile } from '@dd/core/helpers/fs';
import { ROOT } from '@dd/tools/constants';
import { glob } from 'glob';
import path from 'path';

import {
    assertLiveDebuggerArtifacts,
    assertLiveDebuggerBuildOutput,
} from '../assertions/live-debugger';
import { getTargetCommandEnvironment } from '../environment';
import { isJsonObject, parseJsonObject, readFiles, restoreSnapshots } from '../files';
import { CanaryCommandError, runCheckedCommand } from '../runner';
import type {
    ArtifactSpec,
    CanaryPhase,
    CanaryTarget,
    CanaryVariant,
    CommandSpec,
    TargetSetupContext,
} from '../types';

const ESBUILD_PACKAGE = '@datadog/esbuild-plugin';
const RSPACK_PACKAGE = '@datadog/rspack-plugin';
// Every phase loads both packages: web-ui's Rspack builds import helpers from the
// esbuild plugin, and its esbuild builds bundle their output again with Rspack.
const LOCAL_PACKAGES = [ESBUILD_PACKAGE, RSPACK_PACKAGE];
const LOCAL_PACKAGE_DIRECTORIES = [
    'packages/published/esbuild-plugin',
    'packages/published/rspack-plugin',
];
const WEB_UI_PACKAGE_JSON = 'package.json';
const WEB_UI_LOCKFILE = 'yarn.lock';
const WEB_UI_BUILD_COMMAND = 'packages/apps/devx/commands/build-spa/build-spa.ts';
const WEB_UI_BUILD_PLUGIN_CONFIG = 'packages/apps/tools/lib/build-plugin/build-plugin.ts';
const CANARY_OUTPUT_PREFIX = 'live-debugger-canary';
const JAVASCRIPT_PATTERNS = ['**/*.js'];
const DEFAULT_MAX_OLD_SPACE_SIZE_MB = 16_384;

// web-ui only turns Live Debugger on in its Rspack builds. When the esbuild phase
// runs, setup lifts that condition. Rspack builds already meet it, so the other
// phases build as before. web-ui still only starts the Browser Debugger SDK in
// Rspack builds, so the esbuild phase checks the build, not the running app.
const RSPACK_ONLY_LIVE_DEBUGGER = "bundler === 'rspack' && plugins.includes('liveDebugger')";
const ANY_BUNDLER_LIVE_DEBUGGER = "plugins.includes('liveDebugger')";

// The entries of the main build. Each phase builds the entries' variant for its
// bundler, such as spa-rspack or spa-esbuild.
const MAIN_ENTRIES = [
    'spa',
    'react-core',
    'dd-login',
    'embed',
    'polyfills',
    'spa-internal',
    'snapshot-print',
];

type WebUiPhaseId = 'main' | 'federated' | 'esbuild';

const ESBUILD_PHASE_ID: WebUiPhaseId = 'esbuild';

const getMainEntriesArgument = (bundler: 'esbuild' | 'rspack'): string => {
    const entries = MAIN_ENTRIES.map((entry) => `${entry}-${bundler}`);
    return `--entries=${entries.join(',')}`;
};

const PHASES: Record<WebUiPhaseId, { buildTool: 'esbuild' | 'rspack'; args: string[] }> = {
    main: {
        buildTool: 'rspack',
        args: ['--bundler=rspack', getMainEntriesArgument('rspack')],
    },
    federated: {
        buildTool: 'rspack',
        args: ['--bundler=rspack', '--split-deploys', '--entry-preset=split-deploys'],
    },
    // web-ui bundles esbuild's output again with Rspack, so this phase's build times
    // and sizes include that step.
    esbuild: {
        buildTool: 'esbuild',
        args: ['--bundler=esbuild', getMainEntriesArgument('esbuild')],
    },
};

export const allowLiveDebuggerWithEsbuild = (config: string): string => {
    const occurrences = config.split(RSPACK_ONLY_LIVE_DEBUGGER).length - 1;
    if (occurrences !== 1) {
        throw new CanaryCommandError(
            `Expected one "${RSPACK_ONLY_LIVE_DEBUGGER}" in ${WEB_UI_BUILD_PLUGIN_CONFIG}, found ${occurrences}. Update the web-ui canary target.`,
        );
    }
    return config.replace(RSPACK_ONLY_LIVE_DEBUGGER, ANY_BUNDLER_LIVE_DEBUGGER);
};

export const containsLinkReference = (value: unknown): boolean => {
    if (typeof value === 'string') {
        return /^(?:link|portal):/.test(value);
    }
    if (Array.isArray(value)) {
        return value.some((entry) => containsLinkReference(entry));
    }
    if (!isJsonObject(value)) {
        return false;
    }
    return Object.values(value).some((entry) => containsLinkReference(entry));
};

const getPublishedPackageJsonFiles = async (buildPluginsRoot: string): Promise<string[]> => {
    return glob('packages/published/*-plugin/package.json', {
        absolute: true,
        cwd: buildPluginsRoot,
        nodir: true,
    });
};

const assertPublishedPackagesAreNotPrepared = async (buildPluginsRoot: string): Promise<void> => {
    const packageFiles = await getPublishedPackageJsonFiles(buildPluginsRoot);
    for (const packageFile of packageFiles) {
        const content = await readFile(packageFile);
        const packageJson = parseJsonObject(content, packageFile);
        if ('previousExports' in packageJson) {
            throw new CanaryCommandError(
                `Published packages are already prepared for linking. Revert them before running the canary.`,
            );
        }
    }
};

const assertPublishedPackagesArePrepared = async (buildPluginsRoot: string): Promise<void> => {
    const packageFiles = await getPublishedPackageJsonFiles(buildPluginsRoot);
    for (const packageFile of packageFiles) {
        const content = await readFile(packageFile);
        const packageJson = parseJsonObject(content, packageFile);
        if (!('previousExports' in packageJson)) {
            throw new CanaryCommandError(
                `The prepare-link command did not prepare ${packageFile}.`,
            );
        }
    }
};

const getOutputSubdirectories = (
    phaseId: string,
    variant: CanaryVariant,
): { chunk: string; entry: string } => {
    return {
        entry: `v/${CANARY_OUTPUT_PREFIX}/${phaseId}/${variant}/js`,
        chunk: `${CANARY_OUTPUT_PREFIX}/${phaseId}/${variant}/chunks`,
    };
};

const getArtifactSpec = (root: string, phaseId: string, variant: CanaryVariant): ArtifactSpec => {
    const subdirectories = getOutputSubdirectories(phaseId, variant);
    const staticRoot = path.resolve(root, 'public/static');

    return {
        roots: [
            path.resolve(staticRoot, subdirectories.entry),
            path.resolve(staticRoot, subdirectories.chunk),
        ],
        patterns: JAVASCRIPT_PATTERNS,
    };
};

const getBuildEnvironment = (variant: CanaryVariant): Record<string, string> => {
    const existingNodeOptions = process.env.NODE_OPTIONS?.trim() ?? '';
    const hasHeapLimit = /--max[-_]old[-_]space[-_]size(?:=|\s)/.test(existingNodeOptions);
    const heapOption = `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_SIZE_MB}`;
    const nodeOptions = hasHeapLimit
        ? existingNodeOptions
        : `${existingNodeOptions} ${heapOption}`.trim();

    return {
        BUILD_PLUGIN_DISABLE_METRICS: 'true',
        BUILD_PLUGIN_DISABLE_SOURCEMAPS: 'true',
        BUILD_PLUGIN_LIVE_DEBUGGER: variant === 'control' ? 'false' : 'true',
        BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: variant === 'named-only' ? 'true' : 'false',
        BUILD_PLUGIN_RUM_PRIVACY: 'true',
        BUILD_PLUGIN_UPLOAD_SOURCEMAPS: 'false',
        NODE_OPTIONS: nodeOptions,
    };
};

const getOutputArguments = (phaseId: string, variant: CanaryVariant): string[] => {
    const subdirectories = getOutputSubdirectories(phaseId, variant);
    return [`--entry-subdir=${subdirectories.entry}`, `--chunk-subdir=${subdirectories.chunk}`];
};

const getBuildCommand = (
    root: string,
    phaseId: WebUiPhaseId,
    variant: CanaryVariant,
): CommandSpec => {
    const phaseArguments = PHASES[phaseId].args;
    const outputArguments = getOutputArguments(phaseId, variant);
    return {
        command: 'yarn',
        args: [
            'cli',
            'build-spa',
            ...phaseArguments,
            ...outputArguments,
            '--clean',
            '--no-validate',
        ],
        cwd: root,
        env: getBuildEnvironment(variant),
        label: `${phaseId} ${variant} build`,
    };
};

const getValidationCommand = (
    root: string,
    phaseId: string,
    variant: CanaryVariant,
): CommandSpec => {
    const outputArguments = getOutputArguments(phaseId, variant);
    return {
        command: 'yarn',
        args: ['cli', 'build-spa', ...outputArguments, '--no-build', '--validate'],
        cwd: root,
        label: `${phaseId} ${variant} JavaScript validation`,
    };
};

export const createWebUiPhase = (id: WebUiPhaseId): CanaryPhase => {
    return {
        id,
        buildTool: PHASES[id].buildTool,
        localPackages: LOCAL_PACKAGES,
        getArtifactSpec: (root, variant) => getArtifactSpec(root, id, variant),
        getBuildCommand: (root, variant) => getBuildCommand(root, id, variant),
        getValidationCommand: (root, variant) => getValidationCommand(root, id, variant),
        assertBuildOutput: assertLiveDebuggerBuildOutput,
        assertArtifacts: assertLiveDebuggerArtifacts,
    };
};

const installWebUi = async ({ root, runCommand }: TargetSetupContext): Promise<void> => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    const installSpec: CommandSpec = {
        command: 'yarn',
        args: ['install', '--immutable'],
        cwd: root,
        env: {
            ...targetEnvironment,
            // Like web-ui's own CI: no build needs Puppeteer's browser download.
            PUPPETEER_SKIP_DOWNLOAD: 'true',
        },
        label: 'install web-ui dependencies',
    };
    await runCheckedCommand(runCommand, installSpec);
};

const preflightWebUi = async ({
    buildPluginsRoot,
    phaseIds,
    root,
}: TargetSetupContext): Promise<void> => {
    const packageJsonPath = path.resolve(root, WEB_UI_PACKAGE_JSON);
    const buildCommandPath = path.resolve(root, WEB_UI_BUILD_COMMAND);
    if (!existsSync(packageJsonPath) || !existsSync(buildCommandPath)) {
        throw new CanaryCommandError(
            `${root} does not look like a web-ui checkout. Pass its path with --root.`,
        );
    }

    await assertPublishedPackagesAreNotPrepared(buildPluginsRoot);

    const packageJsonContent = await readFile(packageJsonPath);
    const packageJson = parseJsonObject(packageJsonContent, packageJsonPath);
    if (containsLinkReference(packageJson)) {
        throw new CanaryCommandError(
            'web-ui already contains a link or portal resolution. Unlink it before running the canary.',
        );
    }

    // Only the esbuild phase needs the config changed, so a change to it in web-ui
    // can't stop the Rspack phases.
    if (!phaseIds.includes(ESBUILD_PHASE_ID)) {
        return;
    }
    const buildPluginConfigPath = path.resolve(root, WEB_UI_BUILD_PLUGIN_CONFIG);
    if (!existsSync(buildPluginConfigPath)) {
        throw new CanaryCommandError(
            `web-ui no longer has ${WEB_UI_BUILD_PLUGIN_CONFIG}. Update the web-ui canary target.`,
        );
    }
    // Fail before setup changes anything if the config no longer has the expected shape.
    const buildPluginConfig = await readFile(buildPluginConfigPath);
    allowLiveDebuggerWithEsbuild(buildPluginConfig);
};

const setupWebUi = async ({
    buildPluginsRoot,
    phaseIds,
    registerCleanup,
    root,
    runCommand,
}: TargetSetupContext): Promise<void> => {
    const packageFiles = await getPublishedPackageJsonFiles(buildPluginsRoot);
    const publishedSnapshots = await readFiles(packageFiles);
    const webUiPackageJsonPath = path.resolve(root, WEB_UI_PACKAGE_JSON);
    const webUiLockfilePath = path.resolve(root, WEB_UI_LOCKFILE);
    const webUiSnapshots = await readFiles([webUiPackageJsonPath, webUiLockfilePath]);

    for (const localPackage of LOCAL_PACKAGES) {
        const buildSpec: CommandSpec = {
            command: 'yarn',
            args: ['workspace', localPackage, 'build'],
            cwd: buildPluginsRoot,
            label: `build ${localPackage}`,
        };
        await runCheckedCommand(runCommand, buildSpec);
    }

    registerCleanup({
        name: 'published-package-exports',
        run: async () => {
            const revertSpec: CommandSpec = {
                command: 'yarn',
                args: ['cli', 'prepare-link', '--revert'],
                cwd: buildPluginsRoot,
                label: 'revert prepared package exports',
            };
            await runCheckedCommand(runCommand, revertSpec);
            await restoreSnapshots(publishedSnapshots);
        },
    });

    const prepareSpec: CommandSpec = {
        command: 'yarn',
        args: ['cli', 'prepare-link'],
        cwd: buildPluginsRoot,
        label: 'prepare published package exports',
    };
    await runCheckedCommand(runCommand, prepareSpec);
    await assertPublishedPackagesArePrepared(buildPluginsRoot);

    registerCleanup({
        name: 'web-ui-link',
        run: async () => {
            const unlinkSpec: CommandSpec = {
                command: 'yarn',
                args: ['unlink', '--all'],
                cwd: root,
                label: 'unlink build plugins from web-ui',
            };
            await runCheckedCommand(runCommand, unlinkSpec);
            await restoreSnapshots(webUiSnapshots);

            const installSpec: CommandSpec = {
                command: 'yarn',
                args: ['install', '--immutable', '--mode=skip-build'],
                cwd: root,
                label: 'restore web-ui dependency state',
            };
            await runCheckedCommand(runCommand, installSpec);
        },
    });

    const localPackagePaths = LOCAL_PACKAGE_DIRECTORIES.map((directory) =>
        path.resolve(buildPluginsRoot, directory),
    );
    const linkSpec: CommandSpec = {
        command: 'yarn',
        args: ['link', '-Ap', ...localPackagePaths],
        cwd: root,
        label: 'link local build plugins into web-ui',
    };
    await runCheckedCommand(runCommand, linkSpec);

    if (!phaseIds.includes(ESBUILD_PHASE_ID)) {
        return;
    }
    const buildPluginConfigPath = path.resolve(root, WEB_UI_BUILD_PLUGIN_CONFIG);
    const buildPluginConfig = await readFile(buildPluginConfigPath);
    const configSnapshots = new Map([[buildPluginConfigPath, buildPluginConfig]]);
    registerCleanup({
        name: 'web-ui-build-plugin-config',
        run: () => restoreSnapshots(configSnapshots),
    });

    const patchedConfig = allowLiveDebuggerWithEsbuild(buildPluginConfig);
    await outputFile(buildPluginConfigPath, patchedConfig);
};

export const webUiTarget: CanaryTarget = {
    id: 'web-ui',
    repository: {
        name: 'ddoghq/web-ui',
        branch: 'preprod',
    },
    getDefaultRoot: () => {
        const datadogRoot = process.env.DATADOG_ROOT;
        return datadogRoot ? path.resolve(datadogRoot, 'web-ui') : path.resolve(ROOT, '../web-ui');
    },
    getPhases: () => [
        createWebUiPhase('main'),
        createWebUiPhase('federated'),
        createWebUiPhase('esbuild'),
    ],
    install: installWebUi,
    preflight: preflightWebUi,
    setup: setupWebUi,
};

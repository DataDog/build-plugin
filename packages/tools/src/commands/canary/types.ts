// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { RuntimeBenchmarkResult, RuntimePage, RuntimeSettings } from './runtime';

export const INSTRUMENTED_VARIANTS = ['all-functions', 'named-only'] as const;
export const CANARY_VARIANTS = ['control', ...INSTRUMENTED_VARIANTS] as const;
export type CanaryVariant = (typeof CANARY_VARIANTS)[number];
export type InstrumentedVariant = (typeof INSTRUMENTED_VARIANTS)[number];
export type InterruptSignal = 'SIGINT' | 'SIGTERM';

export type CommandSpec = {
    command: string;
    args: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    label: string;
};

export type CommandResult = {
    durationMs: number;
    exitCode: number | null;
    output: string;
    signal: string | null;
};

export type RunCommand = (spec: CommandSpec) => Promise<CommandResult>;

export type ArtifactSpec = {
    roots: string[];
    patterns: string[];
};

export type ArtifactMeasurement = {
    fileCount: number;
    gzipBytes: number;
    rawBytes: number;
};

export type VariantMeasurement = ArtifactMeasurement & {
    durationMs: number;
};

export type MetricComparison = {
    control: number;
    instrumented: number;
    delta: number;
    deltaPercent: number | null;
};

export type PhaseComparison = {
    durationMs: MetricComparison;
    gzipBytes: MetricComparison;
    rawBytes: MetricComparison;
};

export type CanaryPhase = {
    id: string;
    buildTool: string;
    localPackages: string[];
    getArtifactSpec: (root: string, variant: CanaryVariant) => ArtifactSpec;
    getBuildCommand: (root: string, variant: CanaryVariant) => CommandSpec;
    // Targets without their own output validator can check syntax in assertArtifacts instead.
    getValidationCommand?: (root: string, variant: CanaryVariant) => CommandSpec;
    assertBuildOutput: (result: CommandResult, variant: CanaryVariant) => void;
    assertArtifacts?: (filePaths: string[], variant: CanaryVariant) => Promise<void>;
    // Where an instrumented build writes its Live Debugger symbols, through
    // DD_LIVE_DEBUGGER_SYMBOLS_PATH. Live Debugger refuses to write them inside the
    // build's output directory.
    getSymbolsPath: (root: string, variant: InstrumentedVariant) => string;
    // Checks the content of the symbols that an instrumented build wrote, for
    // targets that need more than what assertBuildOutput checks.
    assertSymbols?: (symbolsPath: string) => Promise<void>;
    // Phases with a runtime spec can also load their builds in Chrome (--runtime).
    runtime?: RuntimeSpec;
};

// What the runtime step serves and loads for a phase.
export type RuntimeSpec = {
    // Directory served as the site root for a variant.
    getServeRoot: (root: string, variant: CanaryVariant) => string;
    // URL paths of files whose names change with their content. They're served with
    // a year-long max-age; everything else is revalidated on every load.
    immutablePaths: RegExp;
    pages: RuntimePage[];
    // Added to Chrome's own, for example --host-resolver-rules.
    chromeFlags: string[];
};

export type RuntimeOptions = {
    settings: RuntimeSettings;
    chromePath: string;
};

export type Cleanup = {
    name: string;
    run: () => Promise<void>;
};

export type RegisterCleanup = (cleanup: Cleanup) => void;

export type TargetSetupContext = {
    buildPluginsRoot: string;
    registerCleanup: RegisterCleanup;
    root: string;
    runCommand: RunCommand;
};

export type TargetRepository = {
    // GitHub repository, as `owner/name`.
    name: string;
    // Branch whose tip the canary builds.
    branch: string;
    // Temporary pin used instead of the branch tip, for example while upstream is
    // broken. Link the tracking issue in the reason.
    pin?: {
        commit: string;
        reason: string;
    };
};

export type CanaryTarget = {
    id: string;
    repository: TargetRepository;
    // Node.js version to use when the checkout doesn't pin one: an exact version, a
    // major or minor version, or an nvm alias such as `lts/*`.
    nodeVersion?: string;
    getDefaultRoot: () => string;
    getPhases: (root: string) => CanaryPhase[];
    install: (context: TargetSetupContext) => Promise<void>;
    preflight: (context: TargetSetupContext) => Promise<void>;
    setup: (context: TargetSetupContext) => Promise<void>;
};

export type VariantReport = VariantMeasurement & {
    outputRoots: string[];
};

export type PhaseReport = {
    id: string;
    buildTool: string;
    localPackages: string[];
    variantOrder: CanaryVariant[];
    variants: Record<CanaryVariant, VariantReport>;
    comparisons: Record<InstrumentedVariant, PhaseComparison>;
};

export type CanaryFailure = {
    message: string;
    stage: string;
};

// Who most likely needs to act on a failed run:
// - plugin: the control build passed but an instrumented build failed, so
//   Live Debugger is the suspect;
// - target: the target, its setup, or its control build failed, so Live
//   Debugger wasn't evaluated;
// - registry: Datadog's npm mirror still holds back package versions published
//   in the last few days, so Live Debugger wasn't evaluated. It clears by itself;
//   CI doesn't alert on it;
// - interrupted: the run was stopped before it finished.
// Readers of report.json check these values, so adding one means bumping
// CanaryReport's schemaVersion.
export type FailureKind = 'plugin' | 'target' | 'registry' | 'interrupted';

// Where an alert about a failed run is written, and the CI links it includes.
export type AlertOptions = {
    path: string;
    links: {
        job: string | undefined;
        pipeline: string | undefined;
    };
};

export type RuntimePhaseReport = RuntimeBenchmarkResult<CanaryVariant> & {
    phase: string;
};

export type RuntimeReport = {
    settings: RuntimeSettings;
    phases: RuntimePhaseReport[];
};

export type CanaryReport = {
    // Bump only for a change that can break a reader of report.json: removing or
    // renaming a field, changing its type, unit or meaning, or adding a value that
    // readers check, such as a new FailureKind. Readers reject versions they don't
    // know but ignore fields they don't read, so every bump breaks them until they're
    // updated, and adding a field or a section doesn't bump it.
    schemaVersion: 5;
    status: 'passed' | 'failed';
    failureKind: FailureKind | null;
    target: string;
    phaseSelection: string;
    runId: string;
    startedAt: string;
    generatedAt: string;
    reportPath: string;
    environment: {
        node: string;
        platform: string;
        arch: string;
    };
    repositories: {
        buildPlugins: {
            root: string;
            commit: string;
            dirty: boolean;
        };
        target: {
            root: string;
            commit: string;
            dirty: boolean;
        };
    };
    phases: PhaseReport[];
    // Only set with --runtime.
    runtime: RuntimeReport | null;
    failures: CanaryFailure[];
};

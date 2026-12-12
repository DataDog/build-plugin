// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, readFile, rm } from '@dd/core/helpers/fs';
import { SYMBOL_TABLE_PATH_ENV } from '@dd/live-debugger-plugin/constants';
import { execute, slugify } from '@dd/tools/helpers';
import type { ChildProcess } from 'child_process';
import { spawn } from 'child_process';
import { glob } from 'glob';
import path from 'path';
import { performance } from 'perf_hooks';
import type { Readable, Writable } from 'stream';
import { gzipSync } from 'zlib';

import { formatRunAlert } from './alert';
import type { GetPublishedAt, HeldPackage } from './registry-hold';
import { findRegistryHold, formatHeldPackages } from './registry-hold';
import {
    findInsufficientVariant,
    hash,
    launchChrome,
    RuntimeAbortedError,
    runRuntimeBenchmark,
    RuntimeVariantError,
} from './runtime';
import { CANARY_VARIANTS } from './types';
import type {
    AlertOptions,
    ArtifactMeasurement,
    ArtifactSpec,
    CanaryFailure,
    CanaryPhase,
    CanaryReport,
    CanaryTarget,
    CanaryVariant,
    Cleanup,
    CommandResult,
    CommandSpec,
    FailureKind,
    InterruptSignal,
    MetricComparison,
    PhaseComparison,
    PhaseReport,
    RunCommand,
    RuntimeOptions,
    RuntimePhaseReport,
    RuntimeSpec,
    VariantMeasurement,
    VariantReport,
} from './types';

const normalizeError = (error: unknown): Error => {
    return error instanceof Error ? error : new Error(String(error));
};

export class CanaryCommandError extends Error {}

// A command that exited unsuccessfully, with its output.
export class CanaryFailedCommandError extends CanaryCommandError {
    readonly output: string;

    constructor(message: string, output: string) {
        super(message);
        this.output = output;
    }
}

// Thrown for commands that are cut short or refused after an interrupt, so retries stop.
export class CanaryInterruptedError extends Error {}

// Thrown when a run failed only because Datadog's npm mirror still holds back
// package versions published in the last few days. CI doesn't alert on it.
export class CanaryRegistryHoldError extends Error {}

// A failed phase, with the stage that failed and who most likely needs to act on it.
export class CanaryPhaseError extends Error {
    readonly kind: FailureKind;
    readonly stage: string;

    constructor(message: string, stage: string, kind: FailureKind, cause: unknown) {
        super(message, { cause });
        this.kind = kind;
        this.stage = stage;
    }
}

type VariantStep = 'build' | 'output' | 'artifacts' | 'validate';

// A failed variant, with the step that failed.
class VariantStepError extends Error {
    readonly step: VariantStep;

    constructor(message: string, step: VariantStep, cause: unknown) {
        super(message, { cause });
        this.step = step;
    }
}

// The output of the command behind a failure, when a command failed.
const getFailedCommandOutput = (error: unknown): string | undefined => {
    let current = error;
    while (current instanceof Error) {
        if (current instanceof CanaryFailedCommandError) {
            return current.output;
        }
        current = current.cause;
    }
    return undefined;
};

// Network-bound steps (fetching the target, installing its dependencies) are retried
// after these delays. Builds and validations are never retried.
export const NETWORK_RETRY_DELAYS_MS = [10_000, 30_000];

const wait = (durationMs: number): Promise<void> => {
    return new Promise((resolve) => {
        setTimeout(resolve, durationMs);
    });
};

export const withRetries = async <T>(task: () => Promise<T>, delaysMs: number[]): Promise<T> => {
    for (const delayMs of delaysMs) {
        try {
            return await task();
        } catch (error) {
            if (error instanceof CanaryInterruptedError) {
                throw error;
            }
            const normalized = normalizeError(error);
            console.log(`\n[Canary] ${normalized.message} Retrying in ${delayMs / 1_000}s.`);
            await wait(delayMs);
        }
    }
    return task();
};

const formatCommandLog = (spec: CommandSpec, output: string, outcome: string): string => {
    const commandLine = [spec.command, ...spec.args].join(' ');
    return `$ ${commandLine}\n# cwd: ${spec.cwd}\n\n${output}\n# ${outcome}\n`;
};

export class StreamingCommandRunner {
    private activeChild: ChildProcess | undefined;
    private interruption: InterruptSignal | undefined;
    private commandCount = 0;
    // When set, each command's output is also written to its own numbered log file.
    private readonly logDirectory: string | undefined;

    constructor(logDirectory?: string) {
        this.logDirectory = logDirectory;
    }

    cancel(signal: InterruptSignal): void {
        this.interruption = signal;
        this.activeChild?.kill(signal);
    }

    private async writeLog(
        sequence: number,
        spec: CommandSpec,
        output: string,
        outcome: string,
    ): Promise<void> {
        if (!this.logDirectory) {
            return;
        }
        const prefix = String(sequence).padStart(2, '0');
        // Keep repository names like owner/name readable in the file name.
        const label = spec.label.replace(/\//g, ' ');
        const fileName = `${prefix}-${slugify(label)}.log`;
        const logPath = path.resolve(this.logDirectory, fileName);
        const log = formatCommandLog(spec, output, outcome);
        await outputFile(logPath, log);
    }

    run: RunCommand = async (spec) => {
        if (this.interruption) {
            throw new CanaryInterruptedError(
                `${spec.label} was not started after ${this.interruption}.`,
            );
        }

        this.commandCount += 1;
        const sequence = this.commandCount;
        const startedAt = performance.now();
        const env = {
            ...process.env,
            ...spec.env,
        };

        return new Promise<CommandResult>((resolve, reject) => {
            const child = spawn(spec.command, spec.args, {
                cwd: spec.cwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            this.activeChild = child;

            let output = '';
            let settled = false;

            const capture = (stream: Readable, destination: Writable): void => {
                stream.setEncoding('utf8');
                stream.on('data', (chunk: string) => {
                    output += chunk;
                    destination.write(chunk);
                });
            };

            capture(child.stdout, process.stdout);
            capture(child.stderr, process.stderr);

            child.once('error', (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                this.activeChild = undefined;
                const logWritten = this.writeLog(sequence, spec, output, `error: ${error.message}`);
                logWritten.then(() => reject(error), reject);
            });

            child.once('close', (exitCode, signal) => {
                if (settled) {
                    return;
                }
                settled = true;
                this.activeChild = undefined;
                const outcome = signal ? `signal ${signal}` : `exit code ${exitCode}`;
                const logWritten = this.writeLog(sequence, spec, output, outcome);
                logWritten.then(() => {
                    if (this.interruption) {
                        const interrupted = new CanaryInterruptedError(
                            `${spec.label} was interrupted by ${this.interruption}.`,
                        );
                        reject(interrupted);
                        return;
                    }
                    resolve({
                        durationMs: performance.now() - startedAt,
                        exitCode,
                        output,
                        signal,
                    });
                }, reject);
            });
        });
    };
}

export const runCheckedCommand = async (
    runCommand: RunCommand,
    spec: CommandSpec,
): Promise<CommandResult> => {
    const result = await runCommand(spec);
    if (result.exitCode === 0) {
        return result;
    }

    const exitDescription = result.signal
        ? `signal ${result.signal}`
        : `exit code ${result.exitCode ?? 'unknown'}`;
    throw new CanaryFailedCommandError(
        `${spec.label} failed with ${exitDescription}.`,
        result.output,
    );
};

const getArtifactFiles = async (spec: ArtifactSpec): Promise<string[]> => {
    const filePaths = new Set<string>();

    for (const root of spec.roots) {
        for (const pattern of spec.patterns) {
            const matches = await glob(pattern, {
                absolute: true,
                cwd: root,
                nodir: true,
            });
            for (const match of matches) {
                filePaths.add(match);
            }
        }
    }

    return Array.from(filePaths).sort();
};

export const measureArtifacts = async (
    spec: ArtifactSpec,
): Promise<ArtifactMeasurement & { filePaths: string[] }> => {
    const filePaths = await getArtifactFiles(spec);
    let gzipBytes = 0;
    let rawBytes = 0;

    for (const filePath of filePaths) {
        const content = await readFile(filePath);
        rawBytes += Buffer.byteLength(content);
        const compressed = gzipSync(content);
        gzipBytes += compressed.length;
    }

    return {
        fileCount: filePaths.length,
        filePaths,
        gzipBytes,
        rawBytes,
    };
};

export const createMetricComparison = (control: number, instrumented: number): MetricComparison => {
    const delta = instrumented - control;
    const deltaPercent = control === 0 ? null : (delta / control) * 100;

    return {
        control,
        instrumented,
        delta,
        deltaPercent,
    };
};

const createPhaseComparison = (
    control: VariantMeasurement,
    instrumented: VariantMeasurement,
): PhaseComparison => {
    return {
        durationMs: createMetricComparison(control.durationMs, instrumented.durationMs),
        gzipBytes: createMetricComparison(control.gzipBytes, instrumented.gzipBytes),
        rawBytes: createMetricComparison(control.rawBytes, instrumented.rawBytes),
    };
};

const getPermutations = <T>(values: readonly T[]): T[][] => {
    if (values.length <= 1) {
        return [[...values]];
    }

    return values.flatMap((value, index) => {
        const remaining = values.filter((_, remainingIndex) => remainingIndex !== index);
        const permutations = getPermutations(remaining);
        return permutations.map((permutation) => [value, ...permutation]);
    });
};

// Every permutation is equally likely, so each pair of variants runs in
// either order equally often across runs.
const VARIANT_ORDERS = getPermutations(CANARY_VARIANTS);

export const getVariantOrder = (runId: string, phaseId: string): CanaryVariant[] => {
    const key = `${runId}:${phaseId}`;
    const index = hash(key) % VARIANT_ORDERS.length;
    return VARIANT_ORDERS[index] ?? [...CANARY_VARIANTS];
};

// Where an instrumented build writes its Live Debugger symbols. Control builds
// don't run Live Debugger.
const getSymbolsPath = (
    phase: CanaryPhase,
    root: string,
    variant: CanaryVariant,
): string | undefined => {
    return variant === 'control' ? undefined : phase.getSymbolsPath(root, variant);
};

const getBuildCommand = (
    phase: CanaryPhase,
    root: string,
    variant: CanaryVariant,
    symbolsPath: string | undefined,
): CommandSpec => {
    const buildCommand = phase.getBuildCommand(root, variant);
    if (!symbolsPath) {
        return buildCommand;
    }
    return {
        ...buildCommand,
        env: {
            ...buildCommand.env,
            [SYMBOL_TABLE_PATH_ENV]: symbolsPath,
        },
    };
};

const measureVariant = async ({
    phase,
    root,
    runCommand,
    variant,
}: {
    phase: CanaryPhase;
    root: string;
    runCommand: RunCommand;
    variant: CanaryVariant;
}): Promise<VariantReport> => {
    let step: VariantStep = 'build';
    try {
        const symbolsPath = getSymbolsPath(phase, root, variant);
        if (symbolsPath) {
            // Symbols left by an earlier build must not pass for this build's.
            await rm(symbolsPath);
        }
        const buildCommand = getBuildCommand(phase, root, variant, symbolsPath);
        const buildResult = await runCheckedCommand(runCommand, buildCommand);
        step = 'output';
        phase.assertBuildOutput(buildResult, variant);

        step = 'artifacts';
        const artifactSpec = phase.getArtifactSpec(root, variant);
        const artifacts = await measureArtifacts(artifactSpec);
        if (artifacts.fileCount === 0) {
            throw new CanaryCommandError(
                `${phase.id} ${variant} build emitted no matching JavaScript files.`,
            );
        }
        if (phase.assertArtifacts) {
            await phase.assertArtifacts(artifacts.filePaths, variant);
        }
        if (symbolsPath && phase.assertSymbols) {
            await phase.assertSymbols(symbolsPath);
        }

        if (phase.getValidationCommand) {
            step = 'validate';
            const validationCommand = phase.getValidationCommand(root, variant);
            await runCheckedCommand(runCommand, validationCommand);
        }

        return {
            durationMs: buildResult.durationMs,
            fileCount: artifacts.fileCount,
            gzipBytes: artifacts.gzipBytes,
            rawBytes: artifacts.rawBytes,
            outputRoots: artifactSpec.roots,
        };
    } catch (error) {
        if (error instanceof CanaryInterruptedError) {
            throw error;
        }
        const normalized = normalizeError(error);
        throw new VariantStepError(normalized.message, step, error);
    }
};

// Builds control after an instrumented variant failed first, to tell a Live
// Debugger failure from a target that doesn't build at all.
const controlPasses = async ({
    phase,
    root,
    runCommand,
}: {
    phase: CanaryPhase;
    root: string;
    runCommand: RunCommand;
}): Promise<boolean> => {
    console.log(`\n[Canary] Running ${phase.id} control build to classify the failure.`);
    try {
        await measureVariant({ phase, root, runCommand, variant: 'control' });
        return true;
    } catch (error) {
        if (error instanceof CanaryInterruptedError) {
            throw error;
        }
        return false;
    }
};

const runPhase = async ({
    phase,
    root,
    runCommand,
    runId,
}: {
    phase: CanaryPhase;
    root: string;
    runCommand: RunCommand;
    runId: string;
}): Promise<PhaseReport> => {
    const variantOrder = getVariantOrder(runId, phase.id);
    const results: Partial<Record<CanaryVariant, VariantReport>> = {};

    for (const variant of variantOrder) {
        console.log(`\n[Canary] Running ${phase.id} ${variant} build.`);
        try {
            results[variant] = await measureVariant({
                phase,
                root,
                runCommand,
                variant,
            });
        } catch (error) {
            if (!(error instanceof VariantStepError)) {
                throw error;
            }
            const stage = `phase:${phase.id}:${variant}:${error.step}`;
            const controlPassed =
                variant !== 'control' &&
                (results.control !== undefined ||
                    (await controlPasses({ phase, root, runCommand })));
            const kind = controlPassed ? 'plugin' : 'target';
            throw new CanaryPhaseError(error.message, stage, kind, error);
        }
    }

    const control = results.control;
    const allFunctions = results['all-functions'];
    const namedOnly = results['named-only'];
    if (!control || !allFunctions || !namedOnly) {
        throw new CanaryCommandError(`${phase.id} did not produce every canary variant.`);
    }

    return {
        id: phase.id,
        buildTool: phase.buildTool,
        localPackages: phase.localPackages,
        variantOrder,
        variants: {
            control,
            'all-functions': allFunctions,
            'named-only': namedOnly,
        },
        comparisons: {
            'all-functions': createPhaseComparison(control, allFunctions),
            'named-only': createPhaseComparison(control, namedOnly),
        },
    };
};

// Fails like a build would: an instrumented variant that doesn't load, or fails
// too many loads, after control did is a plugin failure.
const getRuntimeFailure = (
    phase: CanaryPhase,
    variant: string,
    message: string,
    cause: unknown,
): CanaryPhaseError => {
    const stage = `phase:${phase.id}:${variant}:runtime`;
    const kind = variant === 'control' ? 'target' : 'plugin';
    return new CanaryPhaseError(message, stage, kind, cause);
};

// Checks that Chrome starts before anything is built.
const checkChrome = async (runtime: RuntimeOptions, phases: CanaryPhase[]): Promise<void> => {
    const flags = phases[0]?.runtime?.chromeFlags ?? [];
    const chrome = await launchChrome({ chromePath: runtime.chromePath, flags });
    console.log(`\n[Canary] Runtime step uses ${chrome.version} at ${runtime.chromePath}.`);
    await chrome.close();
};

const runPhaseRuntime = async ({
    abortSignal,
    phase,
    root,
    runId,
    runtime,
    spec,
}: {
    abortSignal: AbortSignal | undefined;
    phase: CanaryPhase;
    root: string;
    runId: string;
    runtime: RuntimeOptions;
    spec: RuntimeSpec;
}): Promise<RuntimePhaseReport> => {
    const variants = CANARY_VARIANTS.map((variant) => ({
        id: variant,
        immutablePaths: spec.immutablePaths,
        root: spec.getServeRoot(root, variant),
    }));
    console.log(`\n[Canary] Loading ${phase.id} builds in Chrome.`);
    try {
        const result = await runRuntimeBenchmark({
            chromeFlags: spec.chromeFlags,
            chromePath: runtime.chromePath,
            controlVariant: 'control',
            log: (message) => console.log(`[Canary] ${phase.id} runtime: ${message}`),
            pages: spec.pages,
            seed: `${runId}:${phase.id}`,
            settings: runtime.settings,
            signal: abortSignal,
            variants,
        });
        return { phase: phase.id, ...result };
    } catch (error) {
        if (error instanceof RuntimeAbortedError || abortSignal?.aborted) {
            const normalized = normalizeError(error);
            throw new CanaryInterruptedError(normalized.message);
        }
        if (error instanceof RuntimeVariantError) {
            throw getRuntimeFailure(phase, error.variant, error.message, error);
        }
        // Anything else, such as Chrome crashing, is a target failure.
        throw error;
    }
};

const getGitState = async (root: string): Promise<{ commit: string; dirty: boolean }> => {
    try {
        const commitResult = await execute('git', ['rev-parse', 'HEAD'], root);
        const statusResult = await execute(
            'git',
            ['status', '--porcelain', '--untracked-files=normal'],
            root,
        );
        return {
            commit: commitResult.stdout.trim(),
            dirty: statusResult.stdout.trim().length > 0,
        };
    } catch {
        return {
            commit: 'unknown',
            dirty: true,
        };
    }
};

const runCleanups = async (
    cleanups: Cleanup[],
    failures: CanaryFailure[],
): Promise<Error | undefined> => {
    let firstError: Error | undefined;

    for (const cleanup of [...cleanups].reverse()) {
        try {
            await cleanup.run();
        } catch (error) {
            const normalized = normalizeError(error);
            failures.push({
                message: normalized.message,
                stage: `cleanup:${cleanup.name}`,
            });
            firstError ??= normalized;
        }
    }

    return firstError;
};

const getFailureKind = (error: Error): FailureKind => {
    if (error instanceof CanaryInterruptedError) {
        return 'interrupted';
    }
    return error instanceof CanaryPhaseError ? error.kind : 'target';
};

// Checks whether a failed command only failed because Datadog's npm mirror still
// holds back new package versions. A failed lookup counts as no hold, so the run
// alerts as usual.
const findFailureRegistryHold = async (
    error: unknown,
    getPublishedAt: GetPublishedAt,
): Promise<HeldPackage[] | undefined> => {
    const output = getFailedCommandOutput(error);
    if (output === undefined) {
        return undefined;
    }
    try {
        const now = Date.now();
        return await findRegistryHold({ getPublishedAt, now, output });
    } catch (lookupError) {
        const normalized = normalizeError(lookupError);
        console.log(
            `\n[Canary] Couldn't check when npm published the refused packages: ${normalized.message}`,
        );
        return undefined;
    }
};

const writeReport = async (report: CanaryReport): Promise<void> => {
    const serialized = JSON.stringify(report, null, 2);
    await outputFile(report.reportPath, `${serialized}\n`);
};

export const runCanary = async ({
    abortSignal,
    alert,
    buildPluginsRoot,
    cleanup,
    getPublishedAt,
    install,
    networkRetryDelaysMs,
    phaseSelection,
    reportPath,
    root,
    runCommand,
    runId,
    runtime,
    target,
}: {
    // Stops the runtime step, also during a page load.
    abortSignal: AbortSignal | undefined;
    // When set, a failed run also writes an alert for the CI notify job.
    alert: AlertOptions | undefined;
    buildPluginsRoot: string;
    // Disposable CI checkouts skip reverting the target's changes.
    cleanup: boolean;
    // Tells a registry hold from other install failures.
    getPublishedAt: GetPublishedAt;
    install: boolean;
    networkRetryDelaysMs: number[];
    phaseSelection: string;
    reportPath: string;
    root: string;
    runCommand: RunCommand;
    runId: string;
    // When set, phases with a runtime spec also load their builds in Chrome.
    runtime: RuntimeOptions | undefined;
    target: CanaryTarget;
}): Promise<CanaryReport> => {
    const startedAt = new Date().toISOString();
    const buildPluginsGit = await getGitState(buildPluginsRoot);
    const targetGit = await getGitState(root);
    const report: CanaryReport = {
        schemaVersion: 5,
        status: 'passed',
        failureKind: null,
        target: target.id,
        phaseSelection,
        runId,
        startedAt,
        generatedAt: startedAt,
        reportPath,
        environment: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
        },
        repositories: {
            buildPlugins: {
                root: buildPluginsRoot,
                ...buildPluginsGit,
            },
            target: {
                root,
                ...targetGit,
            },
        },
        phases: [],
        runtime: runtime ? { settings: runtime.settings, phases: [] } : null,
        failures: [],
    };
    const cleanups: Cleanup[] = [];
    const registerCleanup = (step: Cleanup): void => {
        cleanups.push(step);
    };
    const setupContext = {
        buildPluginsRoot,
        registerCleanup,
        root,
        runCommand,
    };
    let primaryError: Error | undefined;
    let stage = 'preflight';

    try {
        if (install) {
            stage = 'install';
            await withRetries(() => target.install(setupContext), networkRetryDelaysMs);
        }
        stage = 'preflight';
        await target.preflight(setupContext);
        stage = 'setup';
        await target.setup(setupContext);

        const allPhases = target.getPhases(root);
        const selectedPhases =
            phaseSelection === 'all'
                ? allPhases
                : allPhases.filter((phase) => phase.id === phaseSelection);
        if (selectedPhases.length === 0) {
            throw new CanaryCommandError(
                `Target ${target.id} does not define phase "${phaseSelection}".`,
            );
        }
        if (runtime) {
            stage = 'runtime';
            const runtimePhases = selectedPhases.filter((phase) => phase.runtime);
            if (runtimePhases.length === 0) {
                throw new CanaryCommandError(
                    `--runtime: target ${target.id} has no runtime spec for phase "${phaseSelection}".`,
                );
            }
            await checkChrome(runtime, runtimePhases);
        }

        for (const phase of selectedPhases) {
            stage = `phase:${phase.id}`;
            const phaseReport = await runPhase({
                phase,
                root,
                runCommand,
                runId,
            });
            report.phases.push(phaseReport);

            if (runtime && report.runtime && phase.runtime) {
                stage = `phase:${phase.id}:runtime`;
                const runtimeReport = await runPhaseRuntime({
                    abortSignal,
                    phase,
                    root,
                    runId,
                    runtime,
                    spec: phase.runtime,
                });
                report.runtime.phases.push(runtimeReport);
                const insufficient = findInsufficientVariant(runtimeReport.conditions, 'control');
                if (insufficient) {
                    throw getRuntimeFailure(
                        phase,
                        insufficient.variant,
                        insufficient.message,
                        undefined,
                    );
                }
            }
        }
    } catch (error) {
        primaryError = normalizeError(error);
        report.failures.push({
            message: primaryError.message,
            stage: primaryError instanceof CanaryPhaseError ? primaryError.stage : stage,
        });
        report.failureKind = getFailureKind(primaryError);
        // Only failures that happened before Live Debugger was evaluated can come
        // from the mirror holding back dependencies.
        const hold =
            report.failureKind === 'target'
                ? await findFailureRegistryHold(error, getPublishedAt)
                : undefined;
        if (hold) {
            report.failureKind = 'registry';
            const heldPackages = formatHeldPackages(hold);
            primaryError = new CanaryRegistryHoldError(
                `Datadog's npm mirror is still holding back ${heldPackages}. It holds new versions back for 2 days after they're published, so a later run should get them.`,
            );
        }
    } finally {
        if (cleanup) {
            const cleanupError = await runCleanups(cleanups, report.failures);
            primaryError ??= cleanupError;
        } else if (cleanups.length > 0) {
            console.log(`\n[Canary] Skipping ${cleanups.length} cleanup step(s) (--no-cleanup).`);
        }
        report.status = report.failures.length === 0 ? 'passed' : 'failed';
        // Only cleanups failed: the canary setup is broken, not the plugin.
        if (report.status === 'failed') {
            report.failureKind ??= 'target';
        }
        report.generatedAt = new Date().toISOString();

        try {
            await writeReport(report);
            if (alert && report.status === 'failed') {
                const message = formatRunAlert(report, alert.links);
                await outputFile(alert.path, message);
            }
        } catch (error) {
            primaryError ??= normalizeError(error);
        }
    }

    if (primaryError) {
        throw primaryError;
    }

    return report;
};

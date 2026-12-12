// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, readFile, rm } from '@dd/core/helpers/fs';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';

import type { GetPublishedAt } from './registry-hold';
import {
    CanaryInterruptedError,
    CanaryRegistryHoldError,
    createMetricComparison,
    getVariantOrder,
    measureArtifacts,
    runCanary,
    StreamingCommandRunner,
    withRetries,
} from './runner';
import type { CanaryPhase, CanaryTarget, CommandResult, CommandSpec, RunCommand } from './types';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-runner-${process.pid}`);
const SYMBOLS_PATH_ENV = 'DD_LIVE_DEBUGGER_SYMBOLS_PATH';

const unknownPublishTimes: GetPublishedAt = async () => undefined;

const successfulResult = (durationMs: number, output = ''): CommandResult => {
    return {
        durationMs,
        exitCode: 0,
        output,
        signal: null,
    };
};

const createCommand = (root: string, label: string): CommandSpec => {
    return {
        command: 'synthetic-build',
        args: [],
        cwd: root,
        label,
    };
};

const createSyntheticPhase = (root: string): CanaryPhase => {
    return {
        id: 'webpack-production',
        buildTool: 'webpack',
        localPackages: ['@datadog/webpack-plugin'],
        getArtifactSpec: (_targetRoot, variant) => ({
            roots: [path.resolve(root, variant)],
            patterns: ['**/*.js'],
        }),
        getBuildCommand: (_targetRoot, variant) => createCommand(root, `build:${variant}`),
        getValidationCommand: (_targetRoot, variant) => createCommand(root, `validate:${variant}`),
        assertBuildOutput: () => undefined,
        getSymbolsPath: (_targetRoot, variant) => path.resolve(root, `${variant}-symbols.json`),
        assertSymbols: async () => undefined,
    };
};

const createSyntheticTarget = (root: string, cleanupOrder: string[]): CanaryTarget => {
    return {
        id: 'synthetic',
        repository: {
            name: 'example/synthetic',
            branch: 'main',
        },
        getDefaultRoot: () => root,
        getPhases: () => [createSyntheticPhase(root)],
        install: async () => undefined,
        preflight: async () => undefined,
        setup: async ({ registerCleanup }) => {
            registerCleanup({
                name: 'first',
                run: async () => {
                    cleanupOrder.push('first');
                },
            });
            registerCleanup({
                name: 'second',
                run: async () => {
                    cleanupOrder.push('second');
                },
            });
        },
    };
};

const SYNTHETIC_PHASE_ID = 'webpack-production';

const writeVariantOutputs = async (root: string): Promise<void> => {
    const controlPath = path.resolve(root, 'control/app.js');
    const allFunctionsPath = path.resolve(root, 'all-functions/app.js');
    const namedOnlyPath = path.resolve(root, 'named-only/app.js');
    await outputFile(controlPath, 'function app() { return 1; }');
    await outputFile(allFunctionsPath, 'function app() { $dd_probes("app"); return 1; }');
    await outputFile(namedOnlyPath, 'function app() { $dd_probes("app"); return 1; }');
};

// Finds a run ID whose variant order starts with the given variants.
const findRunIdStartingWith = (prefix: string[]): string => {
    for (let run = 0; run < 100; run++) {
        const runId = `run-${run}`;
        const order = getVariantOrder(runId, SYNTHETIC_PHASE_ID);
        if (prefix.every((variant, index) => order[index] === variant)) {
            return runId;
        }
    }
    throw new Error(`No run ID starts with ${prefix.join(', ')}.`);
};

describe('canary runner', () => {
    beforeEach(async () => {
        await rm(TEST_ROOT);
    });

    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should calculate absolute and percentage deltas', () => {
        expect(createMetricComparison(100, 125)).toEqual({
            control: 100,
            instrumented: 125,
            delta: 25,
            deltaPercent: 25,
        });
        expect(createMetricComparison(0, 10)).toEqual({
            control: 0,
            instrumented: 10,
            delta: 10,
            deltaPercent: null,
        });
    });

    test('should choose a stable variant order from the run and phase IDs', () => {
        const first = getVariantOrder('run-1', 'main');
        const second = getVariantOrder('run-1', 'main');
        const sorted = [...first].sort();

        expect(second).toEqual(first);
        expect(sorted).toEqual(['all-functions', 'control', 'named-only']);
    });

    test('should use every variant order across runs', () => {
        const orders = new Set<string>();
        for (let run = 0; run < 60; run++) {
            const order = getVariantOrder(`run-${run}`, 'main');
            orders.add(order.join(','));
        }

        expect(orders.size).toBe(6);
    });

    test('should measure raw and gzip bytes without double-counting overlapping roots', async () => {
        const nestedRoot = path.resolve(TEST_ROOT, 'output/nested');
        const firstPath = path.resolve(TEST_ROOT, 'output/first.js');
        const secondPath = path.resolve(nestedRoot, 'second.js');
        const firstContent = 'console.log("first");';
        const secondContent = 'console.log("second");';
        await outputFile(firstPath, firstContent);
        await outputFile(secondPath, secondContent);

        const measurement = await measureArtifacts({
            roots: [path.resolve(TEST_ROOT, 'output'), nestedRoot],
            patterns: ['**/*.js'],
        });
        const rawBytes = Buffer.byteLength(firstContent) + Buffer.byteLength(secondContent);
        const firstGzip = gzipSync(firstContent);
        const secondGzip = gzipSync(secondContent);
        const gzipBytes = firstGzip.length + secondGzip.length;

        expect(measurement).toEqual({
            fileCount: 2,
            filePaths: [firstPath, secondPath],
            gzipBytes,
            rawBytes,
        });
    });

    test('should run a non-Rspack phase, compare variants, write a report, and clean up', async () => {
        const controlPath = path.resolve(TEST_ROOT, 'control/app.js');
        const allFunctionsPath = path.resolve(TEST_ROOT, 'all-functions/app.js');
        const namedOnlyPath = path.resolve(TEST_ROOT, 'named-only/app.js');
        await outputFile(controlPath, 'function app() { return 1; }');
        await outputFile(allFunctionsPath, 'function app() { $dd_probes("app"); return 1; }');
        await outputFile(namedOnlyPath, 'function app() { $dd_probes("a"); return 1; }');

        const commands: string[] = [];
        const runCommand: RunCommand = async (spec) => {
            commands.push(spec.label);
            if (spec.label === 'build:control') {
                return successfulResult(100);
            }
            if (spec.label === 'build:all-functions') {
                return successfulResult(125);
            }
            if (spec.label === 'build:named-only') {
                return successfulResult(110);
            }
            return successfulResult(1);
        };
        const cleanupOrder: string[] = [];
        const target = createSyntheticTarget(TEST_ROOT, cleanupOrder);
        const reportPath = path.resolve(TEST_ROOT, 'report.json');
        const report = await runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand,
            runId: 'synthetic-run',
            runtime: undefined,
            target,
        });

        expect(report.status).toBe('passed');
        expect(report.phases[0]?.buildTool).toBe('webpack');
        expect(report.phases[0]?.comparisons['all-functions'].durationMs).toEqual({
            control: 100,
            instrumented: 125,
            delta: 25,
            deltaPercent: 25,
        });
        expect(report.phases[0]?.comparisons['named-only'].durationMs).toEqual({
            control: 100,
            instrumented: 110,
            delta: 10,
            deltaPercent: 10,
        });
        expect(report.phases[0]?.comparisons['named-only'].rawBytes.delta).toBe(
            Buffer.byteLength('$dd_probes("a"); '),
        );
        expect(commands).toHaveLength(6);
        expect(cleanupOrder).toEqual(['second', 'first']);
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"schemaVersion": 5');
        expect(serialized).toContain('"buildTool": "webpack"');
        expect(serialized).toContain('"dirty": true');
        expect(report.runtime).toBeNull();
    });

    test('should refuse --runtime before building when no selected phase has a runtime spec', async () => {
        const commands: string[] = [];
        const runCommand: RunCommand = async (spec) => {
            commands.push(spec.label);
            return successfulResult(1);
        };
        const reportPath = path.resolve(TEST_ROOT, 'runtime-report.json');
        const settings = {
            repetitions: 3,
            cpuThrottlingRates: [1],
            network: null,
            lcpSettleMs: 1_000,
            maxWaitMs: 5_000,
            bootstrapResamples: 10,
        };
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand,
            runId: 'runtime-run',
            runtime: { chromePath: '/no/chrome', settings },
            target: createSyntheticTarget(TEST_ROOT, []),
        });

        await expect(promise).rejects.toThrow('has no runtime spec');
        expect(commands).toEqual([]);
        const serialized = await readFile(reportPath);
        const report: unknown = JSON.parse(serialized);
        expect(report).toMatchObject({
            status: 'failed',
            failureKind: 'target',
            runtime: { settings, phases: [] },
            failures: [{ stage: 'runtime' }],
        });
    });

    test('should skip the validation command when a phase validates its artifacts itself', async () => {
        const controlPath = path.resolve(TEST_ROOT, 'control/app.js');
        const allFunctionsPath = path.resolve(TEST_ROOT, 'all-functions/app.js');
        const namedOnlyPath = path.resolve(TEST_ROOT, 'named-only/app.js');
        await outputFile(controlPath, 'function app() { return 1; }');
        await outputFile(allFunctionsPath, 'function app() { $dd_probes("app"); return 1; }');
        await outputFile(namedOnlyPath, 'function app() { $dd_probes("app"); return 1; }');

        const commands: string[] = [];
        const runCommand: RunCommand = async (spec) => {
            commands.push(spec.label);
            return successfulResult(1);
        };
        const assertedVariants: string[] = [];
        const phase: CanaryPhase = {
            ...createSyntheticPhase(TEST_ROOT),
            getValidationCommand: undefined,
            assertArtifacts: async (_filePaths, variant) => {
                assertedVariants.push(variant);
            },
        };
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            getPhases: () => [phase],
        };
        const report = await runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath: path.resolve(TEST_ROOT, 'self-validated-report.json'),
            root: TEST_ROOT,
            runCommand,
            runId: 'self-validated-run',
            runtime: undefined,
            target,
        });

        expect(report.status).toBe('passed');
        expect(commands.sort()).toEqual([
            'build:all-functions',
            'build:control',
            'build:named-only',
        ]);
        expect(assertedVariants.sort()).toEqual(['all-functions', 'control', 'named-only']);
    });

    test('should write failure details and run cleanup in reverse order', async () => {
        const controlPath = path.resolve(TEST_ROOT, 'control/app.js');
        const allFunctionsPath = path.resolve(TEST_ROOT, 'all-functions/app.js');
        await outputFile(controlPath, 'control');
        await outputFile(allFunctionsPath, 'all-functions');

        const runCommand: RunCommand = async () => ({
            durationMs: 10,
            exitCode: 1,
            output: 'build failed',
            signal: null,
        });
        const cleanupOrder: string[] = [];
        const target = createSyntheticTarget(TEST_ROOT, cleanupOrder);
        const reportPath = path.resolve(TEST_ROOT, 'failed-report.json');
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand,
            runId: 'failed-run',
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow('failed with exit code 1');
        expect(cleanupOrder).toEqual(['second', 'first']);
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"status": "failed"');
        expect(serialized).toMatch(/"stage": "phase:webpack-production:[a-z-]+:build"/);
        expect(serialized).toContain('"failureKind": "target"');
    });

    test('should install before preflight and retry a failed install', async () => {
        const controlPath = path.resolve(TEST_ROOT, 'control/app.js');
        const allFunctionsPath = path.resolve(TEST_ROOT, 'all-functions/app.js');
        const namedOnlyPath = path.resolve(TEST_ROOT, 'named-only/app.js');
        await outputFile(controlPath, 'function app() { return 1; }');
        await outputFile(allFunctionsPath, 'function app() { $dd_probes("app"); return 1; }');
        await outputFile(namedOnlyPath, 'function app() { $dd_probes("app"); return 1; }');

        const steps: string[] = [];
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            install: async () => {
                steps.push('install');
                if (steps.length === 1) {
                    throw new Error('Registry unavailable.');
                }
            },
            preflight: async () => {
                steps.push('preflight');
            },
        };
        const report = await runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: true,
            networkRetryDelaysMs: [0, 0],
            phaseSelection: 'all',
            reportPath: path.resolve(TEST_ROOT, 'installed-report.json'),
            root: TEST_ROOT,
            runCommand: async () => successfulResult(1),
            runId: 'installed-run',
            runtime: undefined,
            target,
        });

        expect(report.status).toBe('passed');
        expect(steps).toEqual(['install', 'install', 'preflight']);
    });

    test('should report the install stage once every attempt failed', async () => {
        let attempts = 0;
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            install: async () => {
                attempts += 1;
                throw new Error('Registry unavailable.');
            },
        };
        const reportPath = path.resolve(TEST_ROOT, 'install-failed-report.json');
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: true,
            networkRetryDelaysMs: [0, 0],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand: async () => successfulResult(1),
            runId: 'install-failed-run',
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow('Registry unavailable.');
        expect(attempts).toBe(3);
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"stage": "install"');
    });

    test('should leave registered cleanups unrun when cleanup is disabled', async () => {
        const runCommand: RunCommand = async () => ({
            durationMs: 10,
            exitCode: 1,
            output: 'build failed',
            signal: null,
        });
        const cleanupOrder: string[] = [];
        const target = createSyntheticTarget(TEST_ROOT, cleanupOrder);
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: false,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath: path.resolve(TEST_ROOT, 'no-cleanup-report.json'),
            root: TEST_ROOT,
            runCommand,
            runId: 'no-cleanup-run',
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow('failed with exit code 1');
        expect(cleanupOrder).toEqual([]);
    });

    test('should write each command to its own numbered log file', async () => {
        const logDirectory = path.resolve(TEST_ROOT, 'logs');
        const commandRunner = new StreamingCommandRunner(logDirectory);
        const printSpec: CommandSpec = {
            command: process.execPath,
            args: ['-e', 'console.log("hello from the canary")'],
            cwd: TEST_ROOT,
            label: 'Say hello',
        };
        const failSpec: CommandSpec = {
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
            cwd: TEST_ROOT,
            label: 'Exit early',
        };
        // Spawning needs an existing working directory.
        await outputFile(path.resolve(TEST_ROOT, '.keep'), '');

        const printResult = await commandRunner.run(printSpec);
        const failResult = await commandRunner.run(failSpec);

        expect(printResult.output).toContain('hello from the canary');
        expect(failResult.exitCode).toBe(3);
        const printLog = await readFile(path.resolve(logDirectory, '01-say-hello.log'));
        const failLog = await readFile(path.resolve(logDirectory, '02-exit-early.log'));
        expect(printLog).toContain(`$ ${process.execPath} -e`);
        expect(printLog).toContain('hello from the canary');
        expect(printLog).toContain('# exit code 0');
        expect(failLog).toContain('# exit code 3');
    });

    test('should refuse new commands and stop retrying after an interrupt', async () => {
        const commandRunner = new StreamingCommandRunner();
        commandRunner.cancel('SIGINT');
        let attempts = 0;
        const spec = createCommand(TEST_ROOT, 'interrupted command');

        const promise = withRetries(() => {
            attempts += 1;
            return commandRunner.run(spec);
        }, [0, 0]);

        await expect(promise).rejects.toThrow(CanaryInterruptedError);
        expect(attempts).toBe(1);
    });

    const classificationCases = [
        {
            description: 'blame the plugin when control passes and an instrumented build fails',
            orderPrefix: ['control', 'all-functions'],
            failingBuilds: ['build:all-functions'],
            expectedKind: 'plugin',
            expectedStage: 'phase:webpack-production:all-functions:build',
            expectedCommands: ['build:control', 'validate:control', 'build:all-functions'],
        },
        {
            description: 'build control after an instrumented build fails first',
            orderPrefix: ['named-only'],
            failingBuilds: ['build:named-only'],
            expectedKind: 'plugin',
            expectedStage: 'phase:webpack-production:named-only:build',
            expectedCommands: ['build:named-only', 'build:control', 'validate:control'],
        },
        {
            description: 'blame the target when control fails after an instrumented failure',
            orderPrefix: ['all-functions'],
            failingBuilds: ['build:all-functions', 'build:control'],
            expectedKind: 'target',
            expectedStage: 'phase:webpack-production:all-functions:build',
            expectedCommands: ['build:all-functions', 'build:control'],
        },
        {
            description: 'blame the target when control fails',
            orderPrefix: ['control'],
            failingBuilds: ['build:control'],
            expectedKind: 'target',
            expectedStage: 'phase:webpack-production:control:build',
            expectedCommands: ['build:control'],
        },
    ];

    test.each(classificationCases)(
        'should $description',
        async ({ orderPrefix, failingBuilds, expectedKind, expectedStage, expectedCommands }) => {
            await writeVariantOutputs(TEST_ROOT);
            const runId = findRunIdStartingWith(orderPrefix);
            const target = createSyntheticTarget(TEST_ROOT, []);
            const commands: string[] = [];
            const runCommand: RunCommand = async (spec) => {
                commands.push(spec.label);
                const exitCode = failingBuilds.includes(spec.label) ? 1 : 0;
                return { durationMs: 1, exitCode, output: '', signal: null };
            };
            const reportPath = path.resolve(TEST_ROOT, 'classified-report.json');
            const promise = runCanary({
                abortSignal: undefined,
                alert: undefined,
                buildPluginsRoot: process.cwd(),
                cleanup: true,
                getPublishedAt: unknownPublishTimes,
                install: false,
                networkRetryDelaysMs: [],
                phaseSelection: 'all',
                reportPath,
                root: TEST_ROOT,
                runCommand,
                runId,
                runtime: undefined,
                target,
            });

            await expect(promise).rejects.toThrow('failed with exit code 1');
            expect(commands).toEqual(expectedCommands);
            const serialized = await readFile(reportPath);
            const report: unknown = JSON.parse(serialized);
            expect(report).toMatchObject({
                status: 'failed',
                failureKind: expectedKind,
                failures: [{ stage: expectedStage }],
            });
        },
    );

    test('should name the failing step of a variant', async () => {
        await writeVariantOutputs(TEST_ROOT);
        const phase: CanaryPhase = {
            ...createSyntheticPhase(TEST_ROOT),
            assertBuildOutput: (_result, variant) => {
                if (variant === 'named-only') {
                    throw new Error('No Live Debugger summary.');
                }
            },
        };
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            getPhases: () => [phase],
        };
        const reportPath = path.resolve(TEST_ROOT, 'output-report.json');
        const runId = findRunIdStartingWith(['control']);
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand: async () => successfulResult(1),
            runId,
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow('No Live Debugger summary.');
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"stage": "phase:webpack-production:named-only:output"');
        expect(serialized).toContain('"failureKind": "plugin"');
    });

    test('should have each instrumented build write fresh symbols, and check them', async () => {
        await writeVariantOutputs(TEST_ROOT);
        const syntheticPhase = createSyntheticPhase(TEST_ROOT);
        const allFunctionsSymbolsPath = syntheticPhase.getSymbolsPath(TEST_ROOT, 'all-functions');
        const namedOnlySymbolsPath = syntheticPhase.getSymbolsPath(TEST_ROOT, 'named-only');
        await outputFile(allFunctionsSymbolsPath, 'left by an earlier run');
        await outputFile(namedOnlySymbolsPath, 'left by an earlier run');
        const symbolsPaths: Record<string, string | undefined> = {};
        const runCommand: RunCommand = async (spec) => {
            const symbolsPath = spec.env?.[SYMBOLS_PATH_ENV];
            symbolsPaths[spec.label] = symbolsPath;
            if (symbolsPath) {
                const isLeftOver = existsSync(symbolsPath);
                await outputFile(symbolsPath, isLeftOver ? 'left over' : spec.label);
            }
            return successfulResult(1);
        };
        const checkedSymbols: string[] = [];
        const phase: CanaryPhase = {
            ...syntheticPhase,
            assertSymbols: async (symbolsPath) => {
                const symbols = await readFile(symbolsPath);
                checkedSymbols.push(symbols);
            },
        };
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            getPhases: () => [phase],
        };
        const report = await runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath: path.resolve(TEST_ROOT, 'symbols-report.json'),
            root: TEST_ROOT,
            runCommand,
            runId: 'symbols-run',
            runtime: undefined,
            target,
        });

        expect(report.status).toBe('passed');
        expect(symbolsPaths).toEqual({
            'build:control': undefined,
            'build:all-functions': allFunctionsSymbolsPath,
            'build:named-only': namedOnlySymbolsPath,
            'validate:control': undefined,
            'validate:all-functions': undefined,
            'validate:named-only': undefined,
        });
        expect(checkedSymbols.sort()).toEqual(['build:all-functions', 'build:named-only']);
    });

    test('should blame Live Debugger when the symbols of an instrumented build fail their check', async () => {
        await writeVariantOutputs(TEST_ROOT);
        const phase: CanaryPhase = {
            ...createSyntheticPhase(TEST_ROOT),
            assertSymbols: async () => {
                throw new Error('No symbols.');
            },
        };
        const target: CanaryTarget = {
            ...createSyntheticTarget(TEST_ROOT, []),
            getPhases: () => [phase],
        };
        const reportPath = path.resolve(TEST_ROOT, 'symbols-failure-report.json');
        const runId = findRunIdStartingWith(['control', 'named-only']);
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand: async () => successfulResult(1),
            runId,
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow('No symbols.');
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"stage": "phase:webpack-production:named-only:artifacts"');
        expect(serialized).toContain('"failureKind": "plugin"');
    });

    test('should report an interrupted run as interrupted', async () => {
        await writeVariantOutputs(TEST_ROOT);
        const runCommand: RunCommand = async (spec) => {
            throw new CanaryInterruptedError(`${spec.label} was interrupted by SIGTERM.`);
        };
        const reportPath = path.resolve(TEST_ROOT, 'interrupted-report.json');
        const target = createSyntheticTarget(TEST_ROOT, []);
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt: unknownPublishTimes,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand,
            runId: 'interrupted-run',
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow(CanaryInterruptedError);
        const serialized = await readFile(reportPath);
        expect(serialized).toContain('"failureKind": "interrupted"');
    });

    const registryHoldCases = [
        {
            description: 'report a failure the npm mirror hold explains as a registry hold',
            publishedAgoMs: 60 * 60 * 1_000,
            expected: { error: CanaryRegistryHoldError, failureKind: 'registry' },
        },
        {
            description: 'keep a failure on an older refused version as a target failure',
            publishedAgoMs: 30 * 24 * 60 * 60 * 1_000,
            expected: { error: 'build:control failed with exit code 1.', failureKind: 'target' },
        },
    ];

    test.each(registryHoldCases)('should $description', async ({ publishedAgoMs, expected }) => {
        await writeVariantOutputs(TEST_ROOT);
        const publishedAt = new Date(Date.now() - publishedAgoMs).toISOString();
        const requested: string[] = [];
        const getPublishedAt: GetPublishedAt = async ({ name, version }) => {
            requested.push(`${name}@${version}`);
            return publishedAt;
        };
        const output = '➤ YN0082: │ glob@npm:14.0.6: No candidates found\n';
        const reportPath = path.resolve(TEST_ROOT, 'registry-hold-report.json');
        const runId = findRunIdStartingWith(['control']);
        const target = createSyntheticTarget(TEST_ROOT, []);
        const promise = runCanary({
            abortSignal: undefined,
            alert: undefined,
            buildPluginsRoot: process.cwd(),
            cleanup: true,
            getPublishedAt,
            install: false,
            networkRetryDelaysMs: [],
            phaseSelection: 'all',
            reportPath,
            root: TEST_ROOT,
            runCommand: async () => ({ durationMs: 1, exitCode: 1, output, signal: null }),
            runId,
            runtime: undefined,
            target,
        });

        await expect(promise).rejects.toThrow(expected.error);
        expect(requested).toEqual(['glob@14.0.6']);
        const serialized = await readFile(reportPath);
        expect(serialized).toContain(`"failureKind": "${expected.failureKind}"`);
        expect(serialized).toContain('"stage": "phase:webpack-production:control:build"');
    });

    test('should write an alert only when the run fails', async () => {
        await writeVariantOutputs(TEST_ROOT);
        const alertPath = path.resolve(TEST_ROOT, 'slack-message.txt');
        const alert = {
            path: alertPath,
            links: {
                job: 'https://gitlab.example/jobs/1',
                pipeline: 'https://gitlab.example/pipelines/2',
            },
        };
        const reportPath = path.resolve(TEST_ROOT, 'alert-report.json');
        const runId = findRunIdStartingWith(['control']);
        const target = createSyntheticTarget(TEST_ROOT, []);
        const runWith = (exitCode: number) =>
            runCanary({
                abortSignal: undefined,
                alert,
                buildPluginsRoot: process.cwd(),
                cleanup: true,
                getPublishedAt: unknownPublishTimes,
                install: false,
                networkRetryDelaysMs: [],
                phaseSelection: 'all',
                reportPath,
                root: TEST_ROOT,
                runCommand: async () => ({ durationMs: 1, exitCode, output: '', signal: null }),
                runId,
                runtime: undefined,
                target,
            });

        await runWith(0);
        expect(existsSync(alertPath)).toBe(false);

        const failingRun = runWith(1);
        await expect(failingRun).rejects.toThrow('failed with exit code 1');
        const message = await readFile(alertPath);
        expect(message).toContain('*Kind:* target');
        expect(message).toContain('`phase:webpack-production:control:build`');
        expect(message).toContain('<https://gitlab.example/jobs/1|Job log and artifacts>');
    });
});

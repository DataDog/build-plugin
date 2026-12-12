// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outdent } from 'outdent';

import { LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV } from './published-plugin';
import { CanaryCommandError } from './runner';

export const ESBUILD_PACKAGE = '@datadog/esbuild-plugin';

// Directory a build writes its output under, set for each variant.
export const ESBUILD_OUTPUT_ROOT_ENV = 'CANARY_ESBUILD_OUTPUT_ROOT';

const ESBUILD_IMPORT = /from\s+(['"])esbuild\1/g;

// esbuild has no config file to wrap, unlike Vite. A target's build script
// imports this module instead of esbuild: it forwards every esbuild export, adds
// the Datadog plugin to each build, and moves the build's output under the
// variant's output root, at the same path relative to the target's checkout.
// The build script keeps its own entry points and options.
export const getCanaryEsbuildModule = (targetRoot: string): string => {
    const targetRootLiteral = JSON.stringify(targetRoot);
    return outdent`
        import { datadogEsbuildPlugin } from '${ESBUILD_PACKAGE}';
        import esbuild from 'esbuild';
        import { realpathSync } from 'fs';
        import path from 'path';

        export * from 'esbuild';

        // Builds get their working directory with symlinks resolved.
        const targetRoot = realpathSync(${targetRootLiteral});
        const outputRoot = process.env.${ESBUILD_OUTPUT_ROOT_ENV};
        if (!outputRoot) {
            throw new Error('${ESBUILD_OUTPUT_ROOT_ENV} is not set.');
        }

        const getCanaryOptions = (options) => {
            const workingDirectoryOption = options.absWorkingDir ?? process.cwd();
            const workingDirectory = realpathSync(workingDirectoryOption);
            const moveUnderOutputRoot = (outputPath) => {
                const absolutePath = path.resolve(workingDirectory, outputPath);
                const relativePath = path.relative(targetRoot, absolutePath);
                const isOutsideTarget =
                    relativePath === '..' ||
                    relativePath.startsWith('..' + path.sep) ||
                    path.isAbsolute(relativePath);
                // The canary would neither measure nor check this output.
                if (isOutsideTarget) {
                    throw new Error(absolutePath + ' is outside ' + targetRoot + '.');
                }
                return path.resolve(outputRoot, relativePath);
            };
            const plugins = options.plugins ?? [];
            const canaryOptions = {
                ...options,
                plugins: [
                    ...plugins,
                    datadogEsbuildPlugin({
                        logLevel: 'info',
                        liveDebugger: {
                            enable: process.env.${LIVE_DEBUGGER_ENV} === 'true',
                            namedOnly: process.env.${NAMED_ONLY_ENV} === 'true',
                        },
                    }),
                ],
            };
            if (options.outfile) {
                canaryOptions.outfile = moveUnderOutputRoot(options.outfile);
            }
            if (options.outdir) {
                canaryOptions.outdir = moveUnderOutputRoot(options.outdir);
            }
            return canaryOptions;
        };

        export const build = (options) => {
            const canaryOptions = getCanaryOptions(options);
            return esbuild.build(canaryOptions);
        };
        export const context = (options) => {
            const canaryOptions = getCanaryOptions(options);
            return esbuild.context(canaryOptions);
        };

        export default { ...esbuild, build, context };
    `;
};

// Points a build script's esbuild imports at the canary module. Fails when the
// script has none, since its builds would then run without the Datadog plugin.
export const importCanaryEsbuildModule = (
    script: string,
    scriptName: string,
    moduleSpecifier: string,
): string => {
    const imports = script.match(ESBUILD_IMPORT) ?? [];
    if (imports.length === 0) {
        throw new CanaryCommandError(
            `Expected ${scriptName} to import from "esbuild". Update its canary target.`,
        );
    }
    return script.replace(ESBUILD_IMPORT, `from '${moduleSpecifier}'`);
};

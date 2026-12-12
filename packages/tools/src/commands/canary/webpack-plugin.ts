// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outdent } from 'outdent';

import type { PublishedPlugin } from './published-plugin';
import { LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV, packPublishedPlugin } from './published-plugin';
import type { TargetSetupContext } from './types';

export const WEBPACK_PACKAGE = '@datadog/webpack-plugin';
const WEBPACK_PLUGIN: PublishedPlugin = {
    name: WEBPACK_PACKAGE,
    directory: 'packages/published/webpack-plugin',
};

export type CanaryWebpackConfigOptions = {
    // Names of configurations that the canary doesn't build, such as one that
    // only compiles stylesheets. The build fails if the target's config has no
    // configuration with one of these names.
    skippedConfigNames: readonly string[];
    // Whether to have ts-loader emit source maps, for a target whose tsconfig
    // doesn't. The build fails if no rule of the configuration uses ts-loader.
    typeScriptSourceMaps: boolean;
};

// Wraps a target's own webpack config and adds the Datadog plugin, so the
// target's config file stays untouched. The config can export anything
// webpack-cli accepts: a configuration, a function that returns one, a promise
// of either, or an array of these. A canary build passes webpack-cli one output
// path, and Live Debugger one path for its symbols, which every configuration
// would share, so the config must leave exactly one configuration to build.
export const getCanaryWebpackConfig = (
    baseConfigSpecifier: string,
    { skippedConfigNames, typeScriptSourceMaps }: CanaryWebpackConfigOptions,
): string => {
    const skippedNames = JSON.stringify(skippedConfigNames);
    const enableTypeScriptSourceMaps = JSON.stringify(typeScriptSourceMaps);
    return outdent`
        import { datadogWebpackPlugin } from '${WEBPACK_PACKAGE}';

        import baseConfig from '${baseConfigSpecifier}';

        const skippedConfigNames = ${skippedNames};
        const enableTypeScriptSourceMaps = ${enableTypeScriptSourceMaps};

        const resolveConfig = async (exported, env, argv) => {
            const config = await exported;
            return typeof config === 'function' ? config(env, argv) : config;
        };

        // A loader as a rule or a \`use\` entry names it: \`ts-loader\`, or a path to it.
        const isTsLoader = (loader) => typeof loader === 'string' && /(?:^|[\\\\/])ts-loader(?:[\\\\/]|$)/.test(loader);

        const withSourceMap = (options = {}) => {
            if (typeof options !== 'object') {
                throw new Error('The canary only sets ts-loader options given as an object.');
            }
            return { ...options, compilerOptions: { ...options?.compilerOptions, sourceMap: true } };
        };

        const withTsLoaderSourceMap = (entry) => {
            if (isTsLoader(entry)) {
                return { loader: entry, options: withSourceMap() };
            }
            return isTsLoader(entry?.loader) ? { ...entry, options: withSourceMap(entry.options) } : entry;
        };

        // Rules can also be falsy, which webpack skips.
        const usesTsLoader = (rule) => {
            const entries = [rule?.use ?? []].flat();
            return isTsLoader(rule?.loader) || entries.some((entry) => isTsLoader(entry) || isTsLoader(entry?.loader));
        };

        // ts-loader only emits source maps when the tsconfig asks for them. With them,
        // the final maps lead back to the TypeScript files.
        const addTypeScriptSourceMaps = (config) => {
            const rules = config.module?.rules ?? [];
            if (!rules.some(usesTsLoader)) {
                throw new Error('No rule of the webpack config uses ts-loader, so the canary can\\'t have it emit source maps.');
            }

            const sourceMapRules = rules.map((rule) => {
                if (isTsLoader(rule?.loader)) {
                    return { ...rule, options: withSourceMap(rule.options) };
                }
                if (rule?.use === undefined) {
                    return rule;
                }
                const use = Array.isArray(rule.use) ? rule.use.map(withTsLoaderSourceMap) : withTsLoaderSourceMap(rule.use);
                return { ...rule, use };
            });
            return { ...config, module: { ...config.module, rules: sourceMapRules } };
        };

        export default async (env, argv) => {
            const exported = await resolveConfig(baseConfig, env, argv);
            const exportedConfigs = Array.isArray(exported) ? exported : [exported];
            const configs = await Promise.all(exportedConfigs.map((config) => resolveConfig(config, env, argv)));
            for (const name of skippedConfigNames) {
                if (!configs.some((config) => config.name === name)) {
                    throw new Error(\`The webpack config has no configuration named "\${name}" for the canary to skip.\`);
                }
            }

            const builtConfigs = configs.filter((config) => !skippedConfigNames.includes(config.name));
            if (builtConfigs.length !== 1) {
                throw new Error(\`The canary builds one configuration, but the webpack config leaves \${builtConfigs.length}.\`);
            }

            const [builtConfig] = builtConfigs;
            const config = enableTypeScriptSourceMaps ? addTypeScriptSourceMaps(builtConfig) : builtConfig;
            return {
                ...config,
                plugins: [
                    ...(config.plugins ?? []),
                    datadogWebpackPlugin({
                        logLevel: 'info',
                        liveDebugger: {
                            enable: process.env.${LIVE_DEBUGGER_ENV} === 'true',
                            namedOnly: process.env.${NAMED_ONLY_ENV} === 'true',
                        },
                    }),
                ],
            };
        };
    `;
};

export const packWebpackPlugin = (
    context: TargetSetupContext,
    targetId: string,
): Promise<string[]> => {
    return packPublishedPlugin(context, targetId, WEBPACK_PLUGIN);
};

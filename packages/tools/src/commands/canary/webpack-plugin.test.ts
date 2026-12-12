// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { transform } from 'esbuild';
import vm from 'vm';

import { getBuildEnvironment, LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV } from './published-plugin';
import type { CanaryVariant } from './types';
import type { CanaryWebpackConfigOptions } from './webpack-plugin';
import { getCanaryWebpackConfig, WEBPACK_PACKAGE } from './webpack-plugin';

const BASE_CONFIG_SPECIFIER = './webpack.config.cjs';
const ENV = { production: true };
const ARGV = { mode: 'none' };
const DEFAULT_OPTIONS: CanaryWebpackConfigOptions = {
    skippedConfigNames: [],
    typeScriptSourceMaps: false,
};
const SKIP_CSS: CanaryWebpackConfigOptions = {
    skippedConfigNames: ['CSS'],
    typeScriptSourceMaps: false,
};
const TYPESCRIPT_SOURCE_MAPS: CanaryWebpackConfigOptions = {
    skippedConfigNames: [],
    typeScriptSourceMaps: true,
};
const SOURCE_MAP_OPTIONS = { compilerOptions: { sourceMap: true } };

// What the stub Datadog plugin returns: the options it was created with.
type StubPlugin = { datadogOptions: unknown };

const createStubPlugin = (options: unknown): StubPlugin => {
    return { datadogOptions: options };
};

const getDatadogOptions = (config: unknown): unknown[] => {
    const plugins: unknown[] =
        typeof config === 'object' && config !== null && 'plugins' in config
            ? [config.plugins].flat()
            : [];
    return plugins.flatMap((plugin) => {
        return typeof plugin === 'object' && plugin !== null && 'datadogOptions' in plugin
            ? [plugin.datadogOptions]
            : [];
    });
};

// Runs the generated config the way webpack-cli does, with a stub of the Datadog
// plugin, `baseConfig` as the target's own config, and `environment` as the
// build's environment variables.
const runCanaryConfig = async (
    baseConfig: unknown,
    options: CanaryWebpackConfigOptions,
    environment: Record<string, string | undefined> = {},
): Promise<unknown> => {
    const source = getCanaryWebpackConfig(BASE_CONFIG_SPECIFIER, options);
    const { code } = await transform(source, { format: 'cjs', loader: 'js' });
    const stubRequire = (specifier: string): unknown => {
        if (specifier === WEBPACK_PACKAGE) {
            return { datadogWebpackPlugin: createStubPlugin };
        }
        if (specifier === BASE_CONFIG_SPECIFIER) {
            return baseConfig;
        }
        throw new Error(`The canary config imports ${specifier}.`);
    };
    const canaryModule: { exports: Record<string, unknown> } = { exports: {} };
    const wrapper: unknown = vm.runInThisContext(
        `(function (require, module, process) {${code}\n})`,
    );
    if (typeof wrapper !== 'function') {
        throw new Error('The canary config did not compile to a function.');
    }
    const stubProcess = { env: environment };
    wrapper(stubRequire, canaryModule, stubProcess);

    const exported = canaryModule.exports.default;
    if (typeof exported !== 'function') {
        throw new Error('The canary config does not export a function.');
    }
    const result: unknown = await exported(ENV, ARGV);
    return result;
};

describe('Webpack plugin canary helpers', () => {
    const exportCases: {
        description: string;
        baseConfig: unknown;
        options: CanaryWebpackConfigOptions;
        expected: Record<string, unknown>;
    }[] = [
        {
            description: 'add the plugin to a configuration after its own plugins',
            baseConfig: { name: 'app', plugins: ['own'] },
            options: DEFAULT_OPTIONS,
            expected: { name: 'app', plugins: ['own', expect.anything()] },
        },
        {
            description: 'call a function config with the arguments of webpack-cli',
            baseConfig: (env: unknown, argv: unknown) => ({ name: 'app', env, argv }),
            options: DEFAULT_OPTIONS,
            expected: { name: 'app', env: ENV, argv: ARGV, plugins: [expect.anything()] },
        },
        {
            description: 'call a function config that a promise resolves to',
            baseConfig: Promise.resolve(() => ({ name: 'app' })),
            options: DEFAULT_OPTIONS,
            expected: { name: 'app', plugins: [expect.anything()] },
        },
        {
            description: 'leave out the skipped configurations of an array',
            baseConfig: [{ name: 'app' }, { name: 'CSS' }],
            options: SKIP_CSS,
            expected: { name: 'app', plugins: [expect.anything()] },
        },
        {
            description: 'resolve the functions and promises of an array',
            baseConfig: [() => ({ name: 'app' }), Promise.resolve({ name: 'CSS' })],
            options: SKIP_CSS,
            expected: { name: 'app', plugins: [expect.anything()] },
        },
    ];

    test.each(exportCases)('should $description', async ({ baseConfig, options, expected }) => {
        const config = await runCanaryConfig(baseConfig, options);

        expect(config).toEqual(expected);
    });

    const failureCases = [
        {
            description: 'fail when no configuration has a skipped name',
            baseConfig: [{ name: 'app' }, { name: 'styles' }],
            options: SKIP_CSS,
            expected: 'has no configuration named "CSS"',
        },
        {
            description: 'fail when more than one configuration is left to build',
            baseConfig: [{ name: 'app' }, { name: 'worker' }, { name: 'CSS' }],
            options: SKIP_CSS,
            expected: 'the webpack config leaves 2',
        },
        {
            description: 'fail when no configuration is left to build',
            baseConfig: [{ name: 'CSS' }],
            options: SKIP_CSS,
            expected: 'the webpack config leaves 0',
        },
        {
            description: 'fail when no rule uses ts-loader',
            baseConfig: { module: { rules: [{ test: /\.js$/, use: 'babel-loader' }] } },
            options: TYPESCRIPT_SOURCE_MAPS,
            expected: 'No rule of the webpack config uses ts-loader',
        },
    ];

    test.each(failureCases)('should $description', async ({ baseConfig, options, expected }) => {
        const config = runCanaryConfig(baseConfig, options);

        await expect(config).rejects.toThrow(expected);
    });

    const babelLoader = { loader: 'babel-loader', options: { presets: ['@babel/preset-env'] } };
    const typeScriptCases = [
        {
            description: "add source maps to ts-loader's options in a list of loaders",
            rule: {
                test: /\.ts$/,
                use: [babelLoader, { loader: 'ts-loader', options: { ignoreDiagnostics: [5096] } }],
            },
            expected: {
                test: /\.ts$/,
                use: [
                    babelLoader,
                    {
                        loader: 'ts-loader',
                        options: { ignoreDiagnostics: [5096], ...SOURCE_MAP_OPTIONS },
                    },
                ],
            },
        },
        {
            description: 'give options to a ts-loader that a rule names',
            rule: { test: /\.ts$/, use: 'ts-loader' },
            expected: {
                test: /\.ts$/,
                use: { loader: 'ts-loader', options: SOURCE_MAP_OPTIONS },
            },
        },
        {
            description: "keep ts-loader's own compiler options",
            rule: {
                loader: '/app/node_modules/ts-loader/index.js',
                options: { compilerOptions: { target: 'es2020' } },
            },
            expected: {
                loader: '/app/node_modules/ts-loader/index.js',
                options: { compilerOptions: { target: 'es2020', sourceMap: true } },
            },
        },
    ];

    test.each(typeScriptCases)('should $description', async ({ rule, expected }) => {
        const baseConfig = { module: { rules: [rule, { test: /\.css$/ }, null] } };

        const config = await runCanaryConfig(baseConfig, TYPESCRIPT_SOURCE_MAPS);

        expect(config).toMatchObject({ module: { rules: [expected, { test: /\.css$/ }, null] } });
    });

    test('should leave ts-loader alone unless a target asks for source maps', async () => {
        const rule = { test: /\.ts$/, use: 'ts-loader' };
        const baseConfig = { module: { rules: [rule] } };

        const config = await runCanaryConfig(baseConfig, DEFAULT_OPTIONS);

        expect(config).toMatchObject({ module: { rules: [rule] } });
    });

    const variantCases: {
        variant: CanaryVariant;
        expected: { enable: boolean; namedOnly: boolean };
    }[] = [
        { variant: 'control', expected: { enable: false, namedOnly: false } },
        { variant: 'all-functions', expected: { enable: true, namedOnly: false } },
        { variant: 'named-only', expected: { enable: true, namedOnly: true } },
    ];

    test.each(variantCases)(
        'should set Live Debugger options for the $variant build',
        async ({ variant, expected }) => {
            const buildEnvironment = getBuildEnvironment(variant);
            const environment = {
                [LIVE_DEBUGGER_ENV]: buildEnvironment[LIVE_DEBUGGER_ENV],
                [NAMED_ONLY_ENV]: buildEnvironment[NAMED_ONLY_ENV],
            };

            const config = await runCanaryConfig({ name: 'app' }, DEFAULT_OPTIONS, environment);
            const datadogOptions = getDatadogOptions(config);

            expect(datadogOptions).toEqual([{ logLevel: 'info', liveDebugger: expected }]);
        },
    );
});

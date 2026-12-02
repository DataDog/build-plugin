# Datadog Build Plugins <!-- #omit in toc -->

A set of bundler plugins for:
<!-- #list-of-bundlers -->
- [<img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> esbuild `@datadog/esbuild-plugin`](/packages/published/esbuild-plugin#readme)
- [<img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> Rollup `@datadog/rollup-plugin`](/packages/published/rollup-plugin#readme)
- [<img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> Rspack `@datadog/rspack-plugin`](/packages/published/rspack-plugin#readme)
- [<img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> Vite `@datadog/vite-plugin`](/packages/published/vite-plugin#readme)
- [<img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" /> Webpack `@datadog/webpack-plugin`](/packages/published/webpack-plugin#readme)
<!-- #list-of-bundlers -->

To interact with Datadog directly from your builds.

> [!NOTE]
> **Migrations**:
> - [v1 to v2](/MIGRATIONS.md#v1-to-v2).
> - [v2 to v3](/MIGRATIONS.md#v2-to-v3).

## Table of content <!-- #omit in toc -->

<!-- This is auto generated with yarn cli integrity -->

<!-- #toc -->
-   [Installation](#installation)
-   [Usage](#usage)
-   [Configuration](#configuration)
    -   [`auth.apiKey`](#authapikey)
    -   [`auth.appKey`](#authappkey)
    -   [`auth.site`](#authsite)
    -   [`customPlugins`](#customplugins)
    -   [`enableGit`](#enablegit)
    -   [`gitRepositoryUrl`](#gitrepositoryurl)
    -   [`logLevel`](#loglevel)
    -   [`metadata.name`](#metadataname)
    -   [`metadata.service`](#metadataservice)
    -   [`metadata.version`](#metadataversion)
    -   [`sourcemaps`](#sourcemaps)
-   [Features](#features)
    -   [Error Tracking](#error-tracking-----)
    -   [Metrics](#metrics-----)
    -   [Output](#output-----)
    -   [RUM](#rum-----)
-   [Contributing](#contributing)
-   [License](#license)
<!-- #toc -->

## Installation

-   Yarn

```bash
yarn add -D @datadog/{{bundler}}-plugin
```

-   npm

```bash
npm install --save-dev @datadog/{{bundler}}-plugin
```

## Usage

In your bundler's configuration file:

```js
const { datadog{{Bundler}}Plugin } = require('@datadog/{{bundler}}-plugin');

export const config = {
    plugins: [
        datadog{{Bundler}}Plugin({
            // Configuration
        }),
    ],
};
```

> [!TIP]
> It is best to have the plugin in the first position in order to report every other plugins.

Follow the specific documentation for each bundler:
<!-- #list-of-bundlers -->
- [<img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> esbuild `@datadog/esbuild-plugin`](/packages/published/esbuild-plugin#readme)
- [<img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> Rollup `@datadog/rollup-plugin`](/packages/published/rollup-plugin#readme)
- [<img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> Rspack `@datadog/rspack-plugin`](/packages/published/rspack-plugin#readme)
- [<img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> Vite `@datadog/vite-plugin`](/packages/published/vite-plugin#readme)
- [<img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" /> Webpack `@datadog/webpack-plugin`](/packages/published/webpack-plugin#readme)
<!-- #list-of-bundlers -->

## Configuration

<details>

<summary>Full configuration object</summary>

<!-- #full-configuration -->
```typescript
{
    auth?: {
        apiKey?: string;
        appKey?: string;
        site?: Site;
    };
    customPlugins?: (arg: GetPluginsArg) => UnpluginPlugin[];
    enableGit?: boolean;
    gitRepositoryUrl?: string;
    logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'none',
    metadata?: {
        name?: string;
        service?: string;
        version?: string;
    };
    sourcemaps?:
        | {
              debugId: true;
              upload?: false;
          }
        | {
              bailOnError?: boolean;
              debugId: true;
              dryRun?: boolean;
              duplicateCheck?: boolean;
              experimentalDuplicateCheck?: boolean;
              maxConcurrency?: number;
              upload: true;
          };
    errorTracking?: {
        enable?: boolean;
        sourcemaps?:
            | {
                  bailOnError?: boolean;
                  debugId: true;
                  dryRun?: boolean;
                  duplicateCheck?: boolean;
                  experimentalDuplicateCheck?: boolean;
                  maxConcurrency?: number;
              }
            | {
                  bailOnError?: boolean;
                  debugId?: false;
                  dryRun?: boolean;
                  maxConcurrency?: number;
                  minifiedPathPrefix: string;
                  releaseVersion?: string;
                  service: string;
              };
    };
    metrics?: {
        enable?: boolean;
        enableDefaultPrefix?: boolean;
        enableTracing?: boolean;
        prefix?: string;
        tags?: string[];
        timestamp?: number;
        filters?: ((metric: Metric) => Metric | null)[];
    };
    output?: {
        enable?: boolean;
        path?: string;
        files?: {
            build?: boolean | string;
            bundler?: boolean | string;
            dependencies?: boolean | string;
            errors?: boolean | string;
            logs?: boolean | string;
            metrics?: boolean | string;
            timings?: boolean | string;
            warnings?: boolean | string;
        };
    };
    rum?: {
        enable?: boolean;
        sdk?: {
            applicationId: string;
            clientToken?: string;
            // [...] See https://docs.datadoghq.com/real_user_monitoring/browser/setup/client?tab=rum#configuration for all options.
        };
        sourceCodeContext?:
            | {
                  debugId: true;
                  service?: string;
                  version?: string;
              }
            | {
                  debugId?: false;
                  service?: string;
                  version?: string;
              };
        previewWidget?: {
            enable?: boolean;
            baseline?: string;
            baselineQuery?: {
                url: string;
                applicationId: string;
                env?: string;
                window?: '1d' | '7d' | '30d';
                limit?: number;
                views?: string[];
                headers?: Record<string, string>;
                auth?: { apiKey?: string; appKey?: string };
            };
            version?: string;
            site?: string;
            minSessions?: number;
        };
    };
}
```
<!-- #full-configuration -->

</details>

### `auth.apiKey`

> default `null`

In order to interact with Datadog, you have to use [your own API Key](https://app.datadoghq.com/organization-settings/api-keys).

### `auth.appKey`

> default `null`

In order to interact with Datadog, you have to use [your own Application Key](https://app.datadoghq.com/organization-settings/application-keys).

### `auth.site`

> default `'datadoghq.com'`

The Datadog site to use APIs from, and which Datadog site telemetry metrics and error tracking sourcemaps are sent to. Must be one of the [documented Datadog sites](https://docs.datadoghq.com/getting_started/site/):

- `'datadoghq.com'`
- `'us3.datadoghq.com'`
- `'us5.datadoghq.com'`
- `'datadoghq.eu'`
- `'ddog-gov.com'`
- `'us2.ddog-gov.com'`
- `'ap1.datadoghq.com'`
- `'ap2.datadoghq.com'`
- `'uk1.datadoghq.com'`

You can also prefix any of the sites above with a single-label custom subdomain of letters, digits and inner hyphens (e.g. `'myorg.us5.datadoghq.com'`), if your organization uses a custom Datadog URL. All API calls (metrics, error tracking sourcemaps) still go to the base site.

The value is parsed the way the Datadog apps CLI parses it: surrounding whitespace, a URL scheme and any path are stripped (`'https://myorg.datadoghq.com/'` works), an `app` or `api` subdomain resolves to the base site, and ports are not accepted. An unsupported value (including a whitespace-only one, from configuration or the `DATADOG_SITE` / `DD_SITE` environment variable) will throw at plugin initialization. An empty value is treated as unset, as it is for every other `DATADOG_*` / `DD_*` override variable, such as `DATADOG_API_KEY`; so is a `null` `auth.site` from a plain JavaScript config.

> [!NOTE]
> The `DATADOG_SITE` environment variable takes priority over this configuration.
> The order of precedence is:
> 1. `DATADOG_SITE` environment variable, or `DD_SITE` when `DATADOG_SITE` is unset or empty (highest priority)
> 2. `auth.site` configuration
> 3. `'datadoghq.com'` (default)

### `customPlugins`

> default: `[]`

This is a way for you to inject any [Unplugin Plugin](https://unplugin.unjs.io/guide/) you want.

It's particularly useful to use our [global, shared context](/packages/factory/README.md#global-context) of the main plugin.

And to prototype some new plugins in the same environment.

```typescript
{
    customPlugins: ({ options, context }) => {
        const name = 'my-custom-plugin';
        const log = context.getLogger(name);

        return [{
            name,
            buildStart() {
                log.info('Hello world');
            },
        }]
    };
}
```

Your function will receive three arguments:

- `options`: The options you passed to the main plugin (including your custom plugins).
- `context`: The global context shared accross our plugin.
- `bundler`: The currently running bundler's instance.

The `context` is a shared object that is mutated during the build process.

Your function has to return an array of [Unplugin Plugins definitions](https://unplugin.unjs.io/guide/#supported-hooks).<br/>
You can also use our own [custom hooks](/packages/plugins/custom-hooks#existing-hooks).

<details>

<summary>Full context object</summary>

<!-- #global-context-type -->
<pre>
type GlobalContext = {
    // Trigger an asynchronous <a href="/packages/plugins/custom-hooks#readme" title="CustomHooks">custom hook</a>.
    asyncHook: async (name: string, ...args: any[]) => Promise<void>;
    // Mirror of the user's config.
    auth?: {
        apiKey?: string;
        appKey?: string;
    };
    // Available in the `buildReport` hook.
    build: <a href="/packages/plugins/build-report#readme" title="BuildReport">BuildReport</a>;
    // Available in the `bundlerReport` hook.
    bundler: <a href="/packages/plugins/bundler-report#readme" title="BundlerReport">BundlerReport</a>;
    buildRoot: string;
    env: string;
    getLogger: (name: string) => <a href="#logger" title="Logger">Logger</a>;
    // Available in the `git` hook.
    git?: <a href="/packages/plugins/git#readme" title="Git">Git</a>;
    // Trigger a synchronous <a href="/packages/plugins/custom-hooks#readme" title="CustomHooks">custom hook</a>.
    hook: (name: string, ...args: any[]) => void;
    inject: <a href="/packages/plugins/injection#readme" title="Injection">Injection</a>;
    // The list of all the plugin names that are currently running in the ecosystem.
    pluginNames: string[];
    // The list of all the plugin instances that are currently running in the ecosystem.
    plugins: Plugin[];
    // Send a log to Datadog.
    sendLog: ({ message: string, context?: Record<string, string> }) => Promise<void>;
    // The start time of the build.
    start: number;
    // The version of the plugin.
    version: string;
}
</pre>
<!-- #global-context-type -->

</details>

#### [📝 Full documentation ➡️](/packages/factory#global-context)


### `enableGit`

> default: `true`

Enable the [Git plugin](/packages/plugins/git#readme) to use git information in your build.<br/>
Set to `false` if you don't want to use it, for instance if you see a `Error: No git remotes available` error.

### `gitRepositoryUrl`

> default: detected from the Git remote

Override the repository URL included in Git metadata and sourcemap uploads. Set this to the repository URL recognized by Source Code Integration when CI clones through a mirror or proxy.

```typescript
{
    gitRepositoryUrl: 'https://github.com/my-org/my-repository',
}
```

This option takes precedence over the detected Git remote and also works when the checkout has no remote. The checkout must still contain Git history: the commit SHA, branch, and tracked files are read from it as usual. The checkout's remote configuration is not changed.

Leading and trailing whitespace is removed, and an empty value falls back to remote discovery. URL credentials, query parameters, and fragments are stripped using the same filtering as detected remote URLs. This option does not enable Git metadata collection when `enableGit` is `false` or sourcemap uploads are disabled.

### `logLevel`

> default: `'warn'`

Which level of log do you want to show.

### `metadata.name`
> default: `null`

The name of the build.<br/>
This is used to identify the build in logs, metrics and spans.

### `metadata.service`
> default: `null`

The service of the deployed application, as set in the Datadog browser SDKs.<br/>
This is the canonical place to declare the service once. Plugins that need a service (Live Debugger's symbol upload, RUM source code context, source map upload, etc.) read it from here unless they're given a more specific override.

### `metadata.version`
> default: `null`

An immutable identifier for the deployed build (typically a release tag, a git commit SHA, or a CI build ID).<br/>
This is the canonical place to declare the version once. Plugins that need a build version (for sourcemap upload, source-code resolution, Live Debugger's symbol upload, etc.) can read it from here unless they're given a more specific override. Each plugin's documentation says when it does.

### `sourcemaps`

> default: `null`

Inject a debug ID into each JavaScript bundle and, optionally, upload the corresponding source maps during the build.

```typescript
{
    auth: {
        apiKey: process.env.DATADOG_API_KEY,
        site: 'datadoghq.com',
    },
    sourcemaps: {
        debugId: true,
        upload: true,
    },
}
```

Setting `debugId: true` enables injection. Set `upload: true` to upload the source maps directly from the build plugin. Uploading requires `auth.apiKey` or the `DATADOG_API_KEY` environment variable.

The `bailOnError`, `dryRun`, `duplicateCheck`, and `maxConcurrency` upload options are available when `upload` is `true`. Debug-ID uploads check for existing sourcemaps by default; set `duplicateCheck: false` to opt out. `experimentalDuplicateCheck` remains supported and is used only if `duplicateCheck` is not set.

Existing `rum.sourceCodeContext` and `errorTracking.sourcemaps` configurations remain supported. The top-level `sourcemaps` option can be combined with `rum.sourceCodeContext.service` and `rum.sourceCodeContext.version`; this metadata is independent of debug ID matching. Do not combine the top-level option with `errorTracking.sourcemaps` or with `rum.sourceCodeContext.debugId: false`.

## Features

<!-- #list-of-packages -->
### Error Tracking <img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> <img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> <img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> <img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> <img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" />

> Interact with Error Tracking directly from your build system.

#### [📝 Full documentation ➡️](/packages/plugins/error-tracking#readme)

<details>

<summary>Configuration</summary>

```typescript
datadogWebpackPlugin({
    errorTracking?: {
        enable?: boolean,
        sourcemaps?:
            | {
                  bailOnError?: boolean,
                  debugId: true,
                  dryRun?: boolean,
                  duplicateCheck?: boolean,
                  experimentalDuplicateCheck?: boolean,
                  maxConcurrency?: number,
              }
            | {
                  bailOnError?: boolean,
                  debugId?: false,
                  dryRun?: boolean,
                  maxConcurrency?: number,
                  minifiedPathPrefix: string,
                  releaseVersion?: string,
                  service: string,
              },
    }
});
```

</details>

### Metrics <img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> <img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> <img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> <img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> <img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" />

> Display and send metrics to Datadog.

#### [📝 Full documentation ➡️](/packages/plugins/metrics#readme)

<details>

<summary>Configuration</summary>

```typescript
datadogWebpackPlugin({
    metrics?: {
        enable?: boolean,
        enableDefaultPrefix?: boolean,
        enableTracing?: boolean,
        prefix?: string,
        tags?: string[],
        timestamp?: number,
        filters?: ((metric: Metric) => Metric | null)[],
    }
});
```

</details>

### Output <img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> <img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> <img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> <img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> <img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" />

> Export build reports, metrics, and bundler data to JSON files for analysis and monitoring.

#### [📝 Full documentation ➡️](/packages/plugins/output#readme)

<details>

<summary>Configuration</summary>

```typescript
datadogWebpackPlugin({
    output?: {
        enable?: boolean,
        path?: string,
        files?: {
            build?: boolean | string,
            bundler?: boolean | string,
            dependencies?: boolean | string,
            errors?: boolean | string,
            logs?: boolean | string,
            metrics?: boolean | string,
            timings?: boolean | string,
            warnings?: boolean | string,
        },
    }
});
```

</details>

### RUM <img src="packages/assets/src/esbuild.svg" alt="ESBuild" width="17" /> <img src="packages/assets/src/rollup.svg" alt="Rollup" width="17" /> <img src="packages/assets/src/rspack.svg" alt="Rspack" width="17" /> <img src="packages/assets/src/vite.svg" alt="Vite" width="17" /> <img src="packages/assets/src/webpack.svg" alt="Webpack" width="17" />

> [!NOTE]
> This feature is in **beta** and may misbehave in edgiest cases.
> <br/>
> Interact with Real User Monitoring (RUM) directly from your build system.

#### [📝 Full documentation ➡️](/packages/plugins/rum#readme)

<details>

<summary>Configuration</summary>

```typescript
datadogWebpackPlugin({
    rum?: {
        enable?: boolean,
        sdk?: {
            applicationId: string,
            clientToken?: string,
            // [...] See https://docs.datadoghq.com/real_user_monitoring/browser/setup/client?tab=rum#configuration for all options.
        },
        sourceCodeContext?:
            | {
                  debugId: true,
                  service?: string,
                  version?: string,
              }
            | {
                  debugId?: false,
                  service?: string,
                  version?: string,
              },
        previewWidget?: {
            enable?: boolean,
            baseline?: string,
            baselineQuery?: {
                url: string,
                applicationId: string,
                env?: string,
                window?: '1d' | '7d' | '30d',
                limit?: number,
                views?: string[],
                headers?: Record<string, string>,
                auth?: { apiKey?: string, appKey?: string },
            },
            version?: string,
            site?: string,
            minSessions?: number,
        },
    }
});
```

</details>
<!-- #list-of-packages -->

## Contributing

Check out [CONTRIBUTING.md](/CONTRIBUTING.md) for more information about how to work with the build-plugins ecosystem.

## License

[MIT](/LICENSE)

### [Back to top :arrow_up:](#top) <!-- #omit in toc -->

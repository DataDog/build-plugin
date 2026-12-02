# RUM Plugin <!-- #omit in toc -->

> [!NOTE]
> This feature is in **beta** and may misbehave in edgiest cases.

Interact with Real User Monitoring (RUM) directly from your build system.

<!-- The title and the following line will both be added to the root README.md  -->

## Table of content <!-- #omit in toc -->

<!-- This is auto generated with yarn cli integrity -->

<!-- #toc -->
-   [Configuration](#configuration)
-   [Browser SDK Injection](#browser-sdk-injection)
    -   [Using global `DD_RUM`](#using-global-ddrum)
    -   [rum.sdk.applicationId](#rumsdkapplicationid)
    -   [rum.sdk.clientToken](#rumsdkclienttoken)
-   [Source Code Context](#source-code-context)
    -   [rum.sourceCodeContext.debugId](#rumsourcecodecontextdebugid)
-   [Preview widget](#preview-widget)
    -   [rum.previewWidget.baseline](#rumpreviewwidgetbaseline)
    -   [rum.previewWidget.baselineQuery](#rumpreviewwidgetbaselinequery)
    -   [rum.previewWidget.version](#rumpreviewwidgetversion)
    -   [rum.previewWidget.minSessions](#rumpreviewwidgetminsessions)
<!-- #toc -->

## Configuration

<details>
<summary>Full configuration</summary>

```ts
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
}
```

</details>

**Minimal configuration**:

```ts
rum: {
    sdk: {
        applicationId: 'your_application_id',
    }
}
```

## Browser SDK Injection

Automatically inject the RUM SDK v6 into your application and initialize it.

Full documentation can be found in the [Datadog documentation](https://docs.datadoghq.com/real_user_monitoring/browser/setup/client?tab=rum#configuration).

### Using global `DD_RUM`

You can use [the global `DD_RUM` object](https://docs.datadoghq.com/real_user_monitoring/browser/advanced_configuration/?tab=cdnasync) to interact with the RUM SDK.

> [!NOTE]
> You don't need to use `DD_RUM.onReady()` to wrap your code,
> the plugin makes sure the SDK is loaded before executing your code.

For TypeScript projects, you can declare the global type using the types bundled with the plugin:

```ts
import type { RumTypes } from '@datadog/webpack-plugin'; // or rollup-plugin, vite-plugin, etc.

declare global {
    interface Window {
        DD_RUM?: RumTypes['RumPublicApi'];
    }
}
```

You can also configure `eslint` to recognize the global `DD_RUM` object:

```json
{
    "globals": {
        "DD_RUM": "readonly"
    }
}
```

### rum.sdk.applicationId

> required

The RUM application ID. [Create a new application if necessary](https://app.datadoghq.com/rum/list/create).

### rum.sdk.clientToken

> optional, will be fetched if missing

A [Datadog client token](https://docs.datadoghq.com/account_management/api-app-keys/#client-tokens).

> [!NOTE]
> If not provided, the plugin will attempt to fetch the client token using the API.
> You need to provide both `auth.apiKey` and `auth.appKey` with the `rum_apps_read` permission.

## Source Code Context

Inject metadata that lets Datadog associate runtime stack frames with uploaded source maps.

To inject debug IDs:

```ts
datadogWebpackPlugin({
    sourcemaps: {
        debugId: true,
    },
});
```

To upload the corresponding source maps directly during the build, also set `sourcemaps.upload: true` and configure `auth.apiKey`. See the [Error Tracking plugin documentation](/packages/plugins/error-tracking#sourcemaps-upload) for upload configuration and options.

The existing `rum.sourceCodeContext.debugId` configuration remains supported. Service and version can be provided alongside `debugId`; they identify and filter the application or micro-frontend, while the debug ID independently associates stack frames with source maps.

When `rum.sourceCodeContext.service` isn't set, the plugin falls back to the shared top-level [`metadata.service`](/README.md#metadataservice). Without `debugId`, a service is required in one of the two places.

When `rum.sourceCodeContext.version` isn't set, the plugin falls back to the shared top-level [`metadata.version`](/README.md#metadataversion). With `debugId`, it only does so when `rum.sourceCodeContext.service` is set, so that setting `metadata.service` for another plugin doesn't add the version to every chunk.

### rum.sourceCodeContext.debugId

> default: `false`

Inject a deterministic debug ID into each JavaScript bundle. The RUM SDK uses it to associate stack frames with source maps.

## Preview widget

> Experimental. For preview builds only.

`rum.previewWidget` adds a draggable overlay that shows the current view's LCP, INP and CLS with attribution next to a production p75 baseline, an on-demand accessibility audit (axe-core 4.10.3), and the session's JS errors with links to the preview's sessions in Datadog.

-   The entry gets a small loader that sets `globalThis.__DD_RUM_PREVIEW__ = { env: 'preview', version }` and lazy-loads the widget. The widget and axe-core are separate lazy chunks. Without the option, nothing is added to the bundle.
-   With `rum.sdk`, the plugin initializes RUM with `env: 'preview'`, `version` and `sessionSampleRate: 100`. Apps that initialize RUM themselves can read `__DD_RUM_PREVIEW__` to tag their sessions the same way.
-   The widget reads view events from the RUM SDK through `DD_RUM.addPlugin()` and `registerEventCollectedHook`, and adds no performance observers. It needs a browser SDK that passes the event to that hook.
-   The widget renders in a Shadow DOM, `position: fixed`, outside the page layout.

### rum.previewWidget.baseline

Path to the baseline JSON, relative to the build root. It is inlined in the widget chunk. When it is missing or invalid, the build warns and the widget shows "No baseline".

```json
{
    "service": "my-app",
    "env": "prod",
    "window": "7d",
    "generatedAt": "2026-12-01T09:00:00Z",
    "views": {
        "/checkout": {
            "sessions": 12840,
            "lcp_p75_ms": 2100,
            "inp_p75_ms": 190,
            "cls_p75": 0.03,
            "lighthouse": { "a11y": 94, "failingAudits": ["aria-valid-attr-value"] }
        }
    }
}
```

### rum.previewWidget.baselineQuery

Fetches the baseline at build time from `url` with `baselineQuery.auth`, or the top-level `auth.apiKey` and `auth.appKey` (`DD_API_KEY` / `DD_APP_KEY`), so CI can use a read-only service account and no credential reaches the bundle. Query parameters: `application_id`, `env` (default `prod`), `window` (default `7d`), `limit`, and one `view` per entry of `views`. The response has the baseline shape above. `headers` are added to the request.

When a view's `lighthouse` block has a `testId` and `resultId`, the plugin reads that Synthetics result's Lighthouse report (`POST /api/v1/synthetics/browser/tests/{testId}/results/{resultId}/artifacts` on the same host as `url`, then the signed URL it returns, without Datadog keys) and adds `failingAudits`: the accessibility audits that are scored and below 0.9. This needs `synthetics_read`. A view whose report can't be read keeps its score and logs a warning.

With `baseline` also set, the file is merged under the query result per view, so it can add fields the query doesn't return, such as `lighthouse`. Missing keys or a failed request log a warning and the widget shows "No baseline".

`helpers.rum.fetchPreviewBaseline(query, auth)` and `helpers.rum.mergePreviewBaselines(file, queried)` run the same steps outside a build, for dev servers.

### rum.previewWidget.version

> default: the current git `HEAD`, then `metadata.version`

### rum.previewWidget.minSessions

> default: `100`

Views with fewer production sessions in the baseline show "no baseline".

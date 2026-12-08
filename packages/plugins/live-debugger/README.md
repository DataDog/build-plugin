# Live Debugger Plugin <!-- #omit in toc -->

Automatically instrument JavaScript functions at build time to enable Live Debugger without requiring code rebuilds.

<!-- The title and the following line will both be added to the root README.md  -->

> [!NOTE]
> Browser Live Debugger is in Preview. If you're interested in this feature, contact [Datadog Support](https://docs.datadoghq.com/help/).

## Table of content <!-- #omit in toc -->

<!-- This is auto generated with yarn cli integrity -->

<!-- #toc -->
-   [Prerequisites](#prerequisites)
    -   [Source maps](#source-maps)
    -   [Service and version](#service-and-version)
    -   [Required peer dependencies](#required-peer-dependencies)
-   [Limitations during Preview](#limitations-during-preview)
-   [Configuration](#configuration)
-   [How it works](#how-it-works)
    -   [liveDebugger.enable](#livedebuggerenable)
    -   [metadata.service](#metadataservice)
    -   [metadata.version](#metadataversion)
    -   [liveDebugger.include](#livedebuggerinclude)
    -   [liveDebugger.exclude](#livedebuggerexclude)
    -   [liveDebugger.fileExtensions](#livedebuggerfileextensions)
    -   [liveDebugger.honorSkipComments](#livedebuggerhonorskipcomments)
    -   [liveDebugger.functionTypes](#livedebuggerfunctiontypes)
    -   [liveDebugger.namedOnly](#livedebuggernamedonly)
    -   [liveDebugger.decorators](#livedebuggerdecorators)
    -   [liveDebugger.exceptionReplay](#livedebuggerexceptionreplay)
-   [Symbol upload](#symbol-upload)
-   [Skipped function types](#skipped-function-types)
-   [Bundle size impact](#bundle-size-impact)
-   [Runtime requirements](#runtime-requirements)
    -   [Safe fallback when the SDK is absent](#safe-fallback-when-the-sdk-is-absent)
    -   [Build metadata](#build-metadata)
    -   [Invocation handles](#invocation-handles)
    -   [Activating probes](#activating-probes)
<!-- #toc -->

## Prerequisites

### Source maps

Datadog resolves the deployed build and its source code through the [debug ID in the build metadata](#build-metadata). Upload the build's source maps by debug ID, with Git metadata, to the same Datadog site and organization that receives the Browser Live Debugger data:

- Generate source maps in your bundler, and set `debugId: true` and `upload: true` in the top-level [`sourcemaps`](/#sourcemaps) option. Existing [`errorTracking.sourcemaps`](/packages/plugins/error-tracking#sourcemaps-upload) configurations must upload by debug ID rather than by service and version.
- Keep [`enableGit`](/#enablegit) enabled (the default) and build from a Git checkout of the deployed commit. Set [`gitRepositoryUrl`](/#gitrepositoryurl) if CI clones through a mirror or proxy.
- Set [`auth.site`](/#authsite) to the site that the [Browser Debugger SDK](https://github.com/DataDog/browser-sdk/tree/main/packages/browser-debugger#prerequisites) sends data to, and use an API key from the same organization as the SDK's client token.

### Service and version

Set [`metadata.service`](#metadataservice) and [`metadata.version`](#metadataversion). The plugin needs both to [upload symbols](#symbol-upload). Also pass the same version to the Browser Debugger SDK's `init()`, because the plugin doesn't add it to your build.

### Required peer dependencies

The Live Debugger transform relies on Babel and `magic-string`. To keep the cost of
`@datadog/*-plugin` packages small for projects that don't use Live Debugger, these
are declared as **optional peer dependencies**. When you enable the plugin by
providing a `liveDebugger` configuration, install them in your project:

```bash
# npm
npm install --save-dev @babel/parser @babel/traverse @babel/types magic-string

# yarn
yarn add --dev @babel/parser @babel/traverse @babel/types magic-string

# pnpm
pnpm add --save-dev @babel/parser @babel/traverse @babel/types magic-string
```

If any of these packages is missing when the plugin tries to instrument a file,
the plugin throws an error with the exact install command above.

## Limitations during Preview

Browser Live Debugger is in Preview, with the following limitations:

- Probes can be added only to named functions. Set [`liveDebugger.namedOnly`](#livedebuggernamedonly) to `true` to skip instrumenting anonymous functions, which would only add overhead.
- All instrumented code on a page must come from a single build of one Git repository and commit. Pages that combine separately built or deployed instrumented code, such as micro-frontends, Module Federation remotes, or embedded widgets, aren't supported yet. Monorepos and code-split bundles are fine.
- Your bundler's root directory (such as webpack's `context` or Vite's `root`) must be the root of your Git repository. Otherwise, probes are accepted but never fire. For the same reason, functions in Yarn PnP workspace packages that have peer dependencies can't be probed.
- This plugin and the Browser Debugger SDK may get breaking changes during the Preview. You may need to upgrade, rebuild, and redeploy to keep debugging working, but your application itself should keep working normally.

## Configuration

```ts
liveDebugger?: {
    enable?: boolean;
    include?: (string | RegExp)[];
    exclude?: (string | RegExp)[];
    fileExtensions?: string[] | 'all';
    honorSkipComments?: boolean;
    functionTypes?: FunctionKind[];
    namedOnly?: boolean;
    decorators?: 'legacy' | 'modern';
    exceptionReplay?: boolean;
}
```

Live Debugger also reads the build's service and version from the top-level [`metadata.service`](#metadataservice) and [`metadata.version`](#metadataversion) options.

> [!IMPORTANT]
> Setting [`exclude`](#livedebuggerexclude) or [`fileExtensions`](#livedebuggerfileextensions) replaces that option's defaults rather than adding to them. To add to the defaults, spread `helpers.liveDebugger.exclude` or `helpers.liveDebugger.fileExtensions` into your list.

After each production build, the plugin [uploads symbols](#symbol-upload) to Datadog, which Live Debugger needs to add logpoints to your browser application.

## How it works

The Live Debugger plugin automatically instruments all JavaScript functions in your application at build time. It adds lightweight checks that can be activated at runtime without rebuilding your code.

Each instrumented function gets:
- A short function ID, which stays the same across builds until the function is renamed or moved
- A `$dd_probes()` call that returns active probes for that function (or `undefined` if none)
- Entry point tracking with parameter capture via `$dd_entry()`, which returns a handle identifying the current invocation
- Return value tracking with local variable capture via `$dd_return()`
- Exception tracking via `$dd_throw()`, or via `$dd_catch()` when [`exceptionReplay`](#livedebuggerexceptionreplay) is enabled

The SDK keeps the parameters that `$dd_entry()` captured, so `$dd_return()` and `$dd_throw()` only get them again when the function may reassign one. See [Reassigned parameters](./EXAMPLES.md#reassigned-parameters).

The instrumentation checks whether probes are active by calling `$dd_probes(functionId)`. When no probes are active, the function returns `undefined` and all instrumentation is skipped — only the guarded `$dd_probes` call and a conditional check remain on the hot path. When probes exist but none of them produced an entry (sampling, entry conditions, lifetime budgets), `$dd_entry()` returns `undefined` and the return and throw hooks are skipped too. See [Invocation handles](#invocation-handles).

**Example transformation:**

```js
// Before
function add(a, b) {
    const sum = a + b;
    return sum;
}

// After
function add(a, b) {
    let $dd_p0 = globalThis.$dd_probes && $dd_probes('m1pJX-uI2AIf');
    try {
        let $dd_rv0;
        if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {a, b});
        const sum = a + b;
        return ($dd_rv0 = sum, $dd_p0 ? $dd_return($dd_p0, $dd_rv0, {sum}) : $dd_rv0);
    } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }
}
```

`'m1pJX-uI2AIf'` is the ID of `add` in `src/utils.js`. See [Function IDs](./EXAMPLES.md#function-ids).

This is the most common shape. The transform also handles arrow functions, void and bare returns, multiple returns, local-variable capture, object-literal arrow bodies, derived class constructors (`this` aliasing), anonymous functions, and more. See [**Transformation examples**](./EXAMPLES.md) for the full before/after catalog.

### liveDebugger.enable

> default: `true` when a `liveDebugger` config block is present, `false` otherwise.

Enable or disable the plugin without removing its configuration.

Must be a boolean. Non-boolean values are coerced today but will be rejected in a future major release.

### metadata.service

> default: `undefined`

The service of the browser application, as reported by the Browser Debugger SDK. Set it at the top level of your Datadog plugin configuration:

```ts
datadogBuildPlugins({
    metadata: { service: 'my-app', version: '1.0.0' },
    liveDebugger: {},
});
```

[Symbols](#symbol-upload) are uploaded for this service, and Live Debugger looks them up by the service the SDK reports, so the two must match. Live Debugger injects the value into the runtime-visible [build metadata](#build-metadata), so the Browser Debugger SDK uses it as the default `service` during `init()`.

### metadata.version

> default: `undefined`

An immutable identifier for the deployed browser build. Set it at the top level of your Datadog plugin configuration:

```ts
datadogBuildPlugins({
    metadata: { version: '1.0.0' },
    liveDebugger: {},
});
```

[Symbols](#symbol-upload) are uploaded under this version, and only when it's set.

Live Debugger doesn't add the version to your build: it changes on every build, so it would change every chunk, and browsers would download unchanged chunks again after each deploy. Pass the same version to the Browser Debugger SDK's `init()` instead:

```ts
datadogDebugger.init({
    // ...
    version: '1.0.0',
});
```

Live Debugger finds symbols by the version the SDK reports, so the two must match. If they don't, you can't add logpoints to that build.

### liveDebugger.include

> default: `[]` (all paths)

Array of file patterns to include for instrumentation. Strings are glob patterns resolved relative to the current working directory; regular expressions are matched directly against the file ID. Multiple patterns are alternatives, so a file is included when any pattern matches.

The [`fileExtensions`](#livedebuggerfileextensions) filter is applied independently. For example, `include: ['src/**']` limits instrumentation to the `src` directory without accidentally including CSS or other non-JavaScript assets.

### liveDebugger.exclude

> default: [`helpers.liveDebugger.exclude`](/packages/plugins/live-debugger/src/constants.ts)

Array of file patterns to exclude from instrumentation, written like [`include`](#livedebuggerinclude) patterns. A file is excluded when any pattern matches.

By default, the following are excluded:
- `node_modules` — Third-party dependencies
- Minified files (`.min.js`)
- Bundled third-party Pyodide library (`pyodide-lib/`)
- Vite internal modules (e.g., `vite/modulepreload-polyfill`)
- Virtual modules (Rollup/Vite convention using null byte prefix)
- Rollup commonjs helpers
- Vite browser externals
- Datadog browser SDK packages (`@datadog/browser-*`, when npm linked)
- Datadog browser SDK source files (`browser-sdk/packages/`)

Your list replaces the defaults, so files such as `node_modules` are eligible for instrumentation unless your list excludes them too. Instrumenting `node_modules` makes your build slower and your bundle [larger](#bundle-size-impact). To add patterns, spread the defaults into your list:

```ts
import { datadogWebpackPlugin, helpers } from '@datadog/webpack-plugin';

datadogWebpackPlugin({
    liveDebugger: {
        exclude: [...helpers.liveDebugger.exclude, 'src/generated/**'],
    },
});
```

To use only your own patterns, leave out the defaults. With `exclude: []`, every file that matches [`include`](#livedebuggerinclude) and [`fileExtensions`](#livedebuggerfileextensions) is eligible for instrumentation.

### liveDebugger.fileExtensions

> default: [`helpers.liveDebugger.fileExtensions`](/packages/plugins/live-debugger/src/constants.ts)

Non-empty array of file extensions eligible for instrumentation. Extension matching is case-insensitive and is applied in addition to `include` and `exclude`.

The default extensions are `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, and `.cts`.

Your list replaces the defaults. To also instrument file IDs containing JavaScript produced by another transform, spread the defaults into your list and add their extensions:

```ts
import { datadogWebpackPlugin, helpers } from '@datadog/webpack-plugin';

datadogWebpackPlugin({
    liveDebugger: {
        fileExtensions: [...helpers.liveDebugger.fileExtensions, '.vue'],
    },
});
```

To instrument only some extensions, list just those, such as `fileExtensions: ['.ts', '.tsx']`.

Set `fileExtensions: 'all'` to disable the extension guard. This is intended for advanced configurations where `include` fully identifies instrumentable files.

### liveDebugger.honorSkipComments

> default: `true`

Skip instrumentation of functions marked with the `// @dd-no-instrumentation` comment. This is useful for performance-critical functions where even the no-op overhead should be avoided.

**Example:**

```javascript
// @dd-no-instrumentation
function hotPath() {
    // This function will not be instrumented
}
```

### liveDebugger.functionTypes

> default: `undefined` (all function types)

Array of function kinds to instrument. When unset, all function types are instrumented. Valid values:

- `'functionDeclaration'` — `function foo() {}`
- `'functionExpression'` — `const foo = function() {}`
- `'arrowFunction'` — `const foo = () => {}`
- `'objectMethod'` — `{ foo() {} }`
- `'classMethod'` — `class Foo { foo() {} }`
- `'classPrivateMethod'` — `class Foo { #foo() {} }`

**Example — instrument only function declarations and arrow functions:**

```ts
liveDebugger: {
    functionTypes: ['functionDeclaration', 'arrowFunction'],
}
```

### liveDebugger.namedOnly

> default: `false`

When `true`, only named functions are instrumented. Anonymous callbacks (e.g. `[].map((x) => x)`) are skipped. A function is considered "named" if it has an explicit name via declaration, variable assignment, object/class property, or assignment target.

**Example:**

```ts
liveDebugger: {
    namedOnly: true,
}
```

With `namedOnly: true`:
- `const double = (x) => x * 2` — **instrumented** (named via variable assignment)
- `[1, 2].map((x) => x * 2)` — **skipped** (anonymous callback)
- `function add(a, b) { return a + b; }` — **instrumented** (named declaration)

### liveDebugger.decorators

> default: `'legacy'`

Selects which decorator syntax the parser accepts when reading your source. The parser cannot enable both grammars at once, so pick the one your codebase uses:

- `'legacy'` — TypeScript's `experimentalDecorators` semantics. This covers the vast majority of decorator usage, including Angular, NestJS, and TypeORM, and is the only mode that allows **parameter decorators** (e.g. `constructor(@Inject(TOKEN) svc: Svc)`).
- `'modern'` — the TC39 Stage 3 decorators proposal, including `accessor` auto-accessor fields and decorators placed before `export`. Parameter decorators are not part of this proposal.

If a file uses the decorator style that is **not** selected, it fails to parse and is skipped (left uninstrumented) — it is never miscompiled. Files with no decorators are unaffected by this option.

**Example — opt into Stage 3 decorators:**

```ts
liveDebugger: {
    decorators: 'modern',
}
```

### liveDebugger.exceptionReplay

> default: `false`

When `true`, every instrumented function also reports the exceptions that leave it, whether or not a probe is active, so the Browser Debugger SDK can capture the arguments of each frame an error passes through (Exception Replay). The catch block of each instrumented function calls `$dd_catch` instead of `$dd_throw`, with the function's ID and arguments, and with the invocation handle, so active probes get the exception too:

```javascript
catch($dd_e) { if (globalThis.$dd_catch) $dd_catch('m1pJX-uI2AIf', $dd_e, this, {a, b}, $dd_p0); throw $dd_e; }
```

The call only runs when an exception leaves the function, so it adds no measurable cost to calls that don't throw. It repeats each function's ID and arguments, which grows the uncompressed output but compresses well. See [Bundle size impact](#bundle-size-impact), and the [Exception Replay examples](./EXAMPLES.md#exception-replay).

**Example:**

```ts
liveDebugger: {
    exceptionReplay: true,
}
```

## Symbol upload

To let you add logpoints to your browser application, Live Debugger needs to know which functions each build contains. After each production build, the plugin uploads nonsensitive symbols and metadata to Datadog: the names of the instrumented functions, the files they're in, and their line numbers.

The upload needs:

- an API key;
- a [service](#metadataservice) and a [version](#metadataversion);
- a git repository with a remote, and the [git integration](/README.md#enablegit) enabled;
- source maps, for the line numbers.

With Rspack's persistent cache, use Rspack 1.4 or later. Earlier versions don't keep the function names with the modules they cache, so the symbols leave out the functions of cached modules.

When something is missing, the plugin logs a warning and skips the upload. Development servers and watch mode don't upload symbols. With esbuild, they upload the first build only, because esbuild doesn't tell plugins whether it's watching. The upload never fails your build, and doesn't add anything to your build output.

## Skipped function types

The following function types are always skipped regardless of configuration:
- **Generators** — `function*` declarations and expressions
- **Constructors** — `constructor()` methods in classes
- **Functions that see a local `globalThis` binding** — e.g. a `globalThis` parameter or a module-level `var globalThis`, which would shadow the global the [safe fallback](#safe-fallback-when-the-sdk-is-absent) reads

## Bundle size impact

Instrumentation adds code to every instrumented function, so the emitted JavaScript grows. The growth depends on how much of each chunk is your own code, because `node_modules` is [excluded](#livedebuggerexclude) by default. The added code compresses well, so the gzipped size grows far less than the uncompressed size.

Check the size limits your build enforces before enabling Live Debugger, especially limits on uncompressed file size:

- **Service-worker precache limits**, such as `maximumFileSizeToCacheInBytes` in `vite-plugin-pwa` or Workbox. Depending on the tool, a file over the limit either fails the build or is left out of the precache, so it is no longer available offline.
- **Bundle budgets and size checks**, such as Angular CLI `budgets` with an error threshold, webpack's `performance.hints: 'error'`, or CI tools like `size-limit`.

If a chunk no longer fits, raise the limit, or instrument less of your code with [`include`](#livedebuggerinclude), [`exclude`](#livedebuggerexclude), [`namedOnly`](#livedebuggernamedonly), or [`functionTypes`](#livedebuggerfunctiontypes).

[`exceptionReplay`](#livedebuggerexceptionreplay) adds to this growth, because the catch block of every instrumented function repeats the function's ID and arguments. Most of it compresses away.

## Runtime requirements

The instrumented code calls four global functions at runtime: `$dd_probes`, `$dd_entry`, `$dd_return`, and `$dd_throw`, or `$dd_catch` instead of `$dd_throw` when [`exceptionReplay`](#livedebuggerexceptionreplay) is enabled. These are provided by the **Datadog Browser Debugger SDK** (`@datadog/browser-debugger`).

### Safe fallback when the SDK is absent

Every instrumented function only calls `$dd_probes` when it is defined:

```javascript
let $dd_p0 = globalThis.$dd_probes && $dd_probes('m1pJX-uI2AIf');
```

This ensures that instrumented code never crashes, even if the SDK has not been loaded. Without the SDK, `$dd_p0` is falsy, which causes all `$dd_entry`, `$dd_return`, and `$dd_throw` calls to be skipped (they are guarded by `if (probe)` checks). The `$dd_catch` call has its own `globalThis.$dd_catch` guard, so it's skipped until the SDK defines it.

This also covers instrumented code that runs in another global scope than the page, such as a sandboxed iframe, a worker built from a string, or a function converted to a string and evaluated elsewhere. That code runs normally, but its probes can't fire unless the Browser Debugger SDK is initialized in the same global scope.

### Build metadata

The plugin injects code into every output chunk that defines a `__DD_LIVE_DEBUGGER_BUILD__` global, which the Browser Debugger SDK reads during `init()`:

```javascript
if (typeof globalThis.__DD_LIVE_DEBUGGER_BUILD__ === 'undefined') {
    globalThis.__DD_LIVE_DEBUGGER_BUILD__ = {
        service: 'my-app',
        debugId: '<debug ID of the chunk>',
    };
}
```

- `service` is the [`metadata.service`](#metadataservice) value. It is omitted when `metadata.service` is not set.
- `debugId` is the debug ID of the chunk that defined the global: the same value the [RUM plugin](/packages/plugins/rum#rumsourcecodecontextdebugid) injects into that chunk and that its source map is uploaded with. It is only included when debug IDs are enabled, with the top-level [`sourcemaps.debugId`](/#sourcemaps) option or with `rum.sourceCodeContext.debugId`.

The global is defined even when all the fields are omitted. The first chunk to execute defines it and later chunks leave it untouched. All the source maps of a build are uploaded with the same git metadata, so the debug ID of any of its chunks identifies the build's repository and commit.

### Invocation handles

Each instrumented function holds a single binding that identifies the call currently running:

```js
function add(a, b) {
    let $dd_p0 = globalThis.$dd_probes && $dd_probes('BdQXoSdKDDIx');
    try {
        let $dd_rv0;
        if ($dd_p0) $dd_p0 = $dd_entry($dd_p0, this, {a, b});
        return ($dd_rv0 = a + b, $dd_p0 ? $dd_return($dd_p0, $dd_rv0) : $dd_rv0);
    } catch($dd_e) { if ($dd_p0) $dd_throw($dd_p0, $dd_e); throw $dd_e; }
}
```

`$dd_probes` returns the probes registered for the function, and `$dd_entry` exchanges them for an opaque handle identifying this one invocation. Because the binding is function-scoped, every exit path hands the exit hooks the handle belonging to their own call — so overlapping asynchronous invocations are paired correctly even when they finish out of entry order.

`$dd_entry` returns `undefined` when no probe produced an entry (sampling, entry conditions, lifetime budgets). The exit guards are then false and the return and throw hooks are skipped entirely.

Four properties of this contract are load-bearing for the generated code:

- **The handle is opaque.** Instrumented code only stores it and passes it back. Per-invocation state belongs inside the handle, never in additional positional parameters. When no probe produced an entry, the binding holds a falsy value. If `$dd_entry` throws, it still holds what `$dd_probes` returned.
- **`$dd_return` returns the value it is given.** Its result *is* the instrumented function's return value, so the hooks' parameter positions cannot be reordered without changing what applications return.
- **The SDK keeps the receiver and the arguments `$dd_entry` gets.** `$dd_return` and `$dd_throw` only get them again when they may have changed: the arguments when the function may reassign a parameter, and the receiver in arrow functions inside derived class constructors, where `this` is only available once `super()` returns. `$dd_catch` always gets them, because Exception Replay needs them when no probe is active.
- **`$dd_catch` reports exceptions to probes too.** In builds with [`exceptionReplay`](#livedebuggerexceptionreplay), it's the only hook an exception reaches, so the SDK defines it whenever it defines `$dd_probes`, and reports the exception to the handle's probes whether or not Exception Replay is enabled.

### Activating probes

When the Debugger SDK loads and `DD_DEBUGGER.init()` is called, it defines `$dd_probes` and sets up `$dd_entry`, `$dd_return`, `$dd_throw`, and `$dd_catch`. Probes begin working immediately on the next function invocation — no rebuild required. The ordering of SDK initialization vs. application code execution does not matter.

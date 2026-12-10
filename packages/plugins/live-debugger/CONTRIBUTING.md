# Contributing to Live Debugger <!-- #omit in toc -->

Developer notes for the Live Debugger plugin.

## Table of content <!-- #omit in toc -->

<!-- #toc -->
-   [Development workflow](#development-workflow)
-   [Function IDs](#function-ids)
-   [Symbols](#symbols)
-   [Consumer build canary](#consumer-build-canary)
    -   [Fresh checkouts and CI](#fresh-checkouts-and-ci)
    -   [Page loads in Chrome](#page-loads-in-chrome)
    -   [Excalidraw target](#excalidraw-target)
    -   [Mastodon target](#mastodon-target)
    -   [Chatwoot target](#chatwoot-target)
-   [Runtime benchmark](#runtime-benchmark)
    -   [Running it](#running-it)
    -   [What it measures](#what-it-measures)
    -   [How to interpret the results](#how-to-interpret-the-results)
    -   [Methodology](#methodology)
    -   [Caveats](#caveats)
<!-- #toc -->

## Development workflow

Use the [root contributor guide](../../../CONTRIBUTING.md) for repository setup, formatting, and release process. This page covers the Live Debugger-specific checks that are easy to miss when changing the plugin.

Run the focused unit suite while iterating:

```bash
yarn test:unit packages/plugins/live-debugger
```

Run the package typecheck when changing exported types, option handling, or transform internals:

```bash
yarn workspace @dd/live-debugger-plugin typecheck
```

When changing instrumentation output, add or update cases in [`src/transform/index.test.ts`](./src/transform/index.test.ts). If the generated before/after shape changes in a way users or reviewers should understand, update [`EXAMPLES.md`](./EXAMPLES.md) alongside the tests.

Changes that affect source positions, injected wrappers, return rewriting, or error handling should preserve source maps. Cover those cases in [`src/sourcemap.integration.test.ts`](./src/sourcemap.integration.test.ts).

The Babel packages and `magic-string` are optional peer dependencies for consumers. Keep the transform dependencies lazy-loaded and preserve the user-facing missing-dependency error path. Update [`src/transform/lazy-deps.test.ts`](./src/transform/lazy-deps.test.ts) when touching dependency loading.

Generated code should keep the dormant runtime path small: call `$dd_probes(functionId)` first, and only call `$dd_entry`, `$dd_return`, or `$dd_throw` when a probe is active. Keep the `globalThis.$dd_probes &&` guard before that call: nothing defines `$dd_probes` until the SDK initializes, and never in global scopes without the SDK. Don't turn it into a `typeof` check: minifiers rewrite `typeof x !== 'undefined'` into a relational comparison such as `"u">typeof x`, which costs 5–9 ns per call in every major engine once the SDK is loaded. The truthiness check parses faster than `globalThis.$dd_probes !== void 0`: on a large application, it took 9% off the added parse time, which every cold load pays. Per call, with the SDK loaded, it costs the same in V8's interpreter and in fully optimized code, and 3 to 5 ns more in its Sparkplug and Maglev tiers, so it takes millions of calls in those tiers to use up the parse saving. Firefox and Safari haven't been measured. Generated code must not add string literals besides the function ID: RUM privacy would move them into the module's dictionary, which instrumented functions would then read before the module has run. Keep `$dd_probes` and `$dd_catch` bare identifier calls, because RUM privacy only leaves the function ID inline for that form. That rules out a shorter `globalThis.$dd_probes?.(functionId)` guard. It would also be the only syntax in the output newer than ES2015: most bundlers ship this transform's output as it is, which breaks applications that target older browsers, and esbuild and Vite with an older target rewrite it into a form the symbol scan can't read.

The hooks' signatures, where `handle` is the binding that `$dd_probes` and then `$dd_entry` set, and the optional arguments are left out when they're undefined and the following ones are too, or written `void 0` otherwise:

```js
$dd_probes(functionId)
$dd_entry(probes, self, args?)
$dd_return(handle, value?, locals?, args?, self?)
$dd_throw(handle, error, args?, self?)
// Instead of $dd_throw with Exception Replay.
$dd_catch(functionId, error, self, args, handle)
```

`$dd_return` and `$dd_throw` don't get `this` or the arguments again, because the SDK keeps the ones `$dd_entry` got. They only get the arguments again when the function may reassign a parameter: [`assignsParameters`](./src/transform/scopeTracker.ts) finds assignments, and the transform also counts any `arguments` or `eval` identifier in the function. They get the receiver again when it's the `$dd_t` alias of a derived constructor. `$dd_catch` always gets both, because Exception Replay needs them when no probe is active. Changing these signatures is a breaking change: an SDK and a build from different versions read each other's exit-hook calls with the arguments in the wrong places, so release the SDK change together with the plugin change. With Exception Replay, `$dd_catch` is the only hook an exception reaches, so the SDK must define it along with `$dd_probes` and report the exception to the handle's probes before any Exception Replay check.

When adding or changing `liveDebugger` configuration, update [`src/types.ts`](./src/types.ts), [`src/validate.ts`](./src/validate.ts), [`src/validate.test.ts`](./src/validate.test.ts), and the consumer-facing [`README.md`](./README.md).

## Function IDs

Every instrumented function passes its ID to `$dd_probes`, and to `$dd_catch` with Exception Replay. Outside the plugin, IDs are opaque: Datadog stores them with the symbols and the Browser Debugger SDK matches probes on them, so the format can change here alone. The ID is the first 12 characters of the base64url SHA-256 of the function's readable ID, which [`src/transform/functionId.ts`](./src/transform/functionId.ts) generates during the transform's traversal, as described below. The user docs only say that IDs are opaque and when they change, in [`EXAMPLES.md`](./EXAMPLES.md#function-ids): don't document the readable format there.

- The code repeats the ID in every instrumented function, and readable IDs are long in large applications, where paths are deep: 115 characters on average in a sample of 15,000 files of a large application. Applications that serve or cache files without compressing them pay for every byte. On that sample, hashes cut the code that the instrumentation adds from 17.4 to 11.0 MB, or from 27.0 to 14.3 MB with Exception Replay, and V8's added parse time by 1 to 9%, or 17 to 27% with Exception Replay. Hashes compress worse than paths, though: the gzipped code grows from 1.78 to 2.04 MB, or from 2.37 to 2.51 MB with Exception Replay.
- 72 bits keep collisions negligible: a build with a million functions has about one chance in ten billion of having one. The hash is stable across builds because the readable ID is, and changing how it's computed changes every function's ID.
- The hash is of the readable ID's UTF-8, except for IDs with a lone surrogate, which only string keys can hold: UTF-8 can't encode it, so they're hashed as the byte `0xFF`, which UTF-8 never has, followed by their UTF-16LE without a byte order mark.
- Only the symbols say which function an ID stands for, so the Browser Debugger SDK can't tell the file or the name of a function from its ID.

Readable IDs:

A function's readable ID is the path of its file, relative to the git repository root, followed by `;` and the function's qualified name. Without a git repository, the path is relative to the build root instead.

The qualified name is the function's own name, prefixed by the qualified name of the closest named function or class around it: `<class>.` for methods and class properties, `<function>/` otherwise. Getters and setters end with `:get` and `:set`, and functions without a name are `<anonymous>`. Anonymous functions and classes don't prefix the names of the functions inside them, and neither do object literals. For example, in `src/cart.js`:

| Function | Readable ID |
| --- | --- |
| `function add() {}` | `src/cart.js;add` |
| `total` in `class Cart { total() {} }` | `src/cart.js;Cart.total` |
| The `size` getter in `class Cart { get size() {} }` | `src/cart.js;Cart.size:get` |
| The arrow in `class Cart { handler = () => {} }` | `src/cart.js;Cart.handler` |
| The callback in `function doubleAll(xs) { return xs.map((x) => x * 2); }` | `src/cart.js;doubleAll/<anonymous>` |
| `open` in `function make() { return class Box { open() {} }; }` | `src/cart.js;make/Box.open` |

When several functions of a file have the same qualified name, such as two callbacks in the same function, the second one gets `#1`, the third one `#2`, and so on, in source order:

```js
function load() {
    // src/cart.js;load/<anonymous>
    fetchItems().then((items) => render(items));
    // src/cart.js;load/<anonymous>#1
    fetchPrices().then((prices) => render(prices));
}
```

- The path part is computed once per module by [`getFunctionIdPath`](./src/paths.ts): the query string is removed, Yarn PnP virtual folders are resolved, and the path is made relative to the git repository root, or to the build root outside a repository. Symlinks are only resolved for files outside the root, so most modules don't touch the file system.
- The name part has no line numbers, so a function keeps its ID when the code around it changes. Duplicate qualified names get a `#<n>` suffix in traversal order. The suffix is assigned before any skip check, so `namedOnly`, `functionTypes`, and skip comments don't change the IDs of other functions.
- A function's suffix changes when a function with the same qualified name is added before it. That's accepted, like a move.
- Names come from the code the plugin transforms, which earlier loaders may have compiled, not from the original source. Original names would need the input source map, which only webpack and Rspack provide, and decoding it for every module would cost build time.
- IDs are only unique within a module. Modules of the same file, such as a file imported with different queries, can share IDs.

Keep the generation O(functions) per module, with no extra parsing and no per-function file system calls.

## Symbols

The plugin collects the symbols of the instrumented functions that ship in a build and uploads them to Datadog's Symbol Database. Each function has its ID, a display name, the path relative to the git repository root, and the original line range. The code lives in [`src/symbol-table`](./src/symbol-table).

The upload is on by default, and the README lists [what it needs](./README.md#symbol-upload). When it can't happen, the symbols aren't collected either, so the build does no extra work. To inspect the symbols, set `DD_LIVE_DEBUGGER_SYMBOLS_PATH` to a file path: the plugin then also writes them there, in the format of the upload's file part.

```bash
DD_LIVE_DEBUGGER_SYMBOLS_PATH=/tmp/live-debugger-symbols.json yarn build
```

The dump is never written inside the bundler's output directory, and neither collecting nor uploading the symbols ever fails the build: problems are logged as warnings.

How it works:

- After a one-off build, outside watch mode and dev servers, the plugin scans the text of every emitted JavaScript chunk, without parsing it. It doesn't use the transform hook, which doesn't run for modules restored from a persistent cache and doesn't know which functions tree-shaking removes.
- Every instrumented function has exactly one `$dd_probes('<id>')` call at the start of its body and one call at its end: `$dd_throw(`, or `$dd_catch(` with Exception Replay. The scan pairs them like brackets, which also gives each function's parent.
- The transform anchors the `$dd_probes` call to the original body's opening brace, which gives the start line through the chunk's final source map. The end line is the last mapped position up to the `$dd_throw` or `$dd_catch` call: for block bodies that's the closing brace. The code appended after an arrow function's expression body has no mapping, and minifiers leave some tokens unmapped, so the closest mapped token before it is used instead.
- The path and display name come from the readable ID that the function ID is the hash of, whose path the transform already made relative to the git root. Without a git repository, no symbols are collected.
- The transform keeps each module's readable IDs with the module, where the bundler caches them with its code, so modules that come from a cache keep them too. [`src/symbol-table/readable-ids.ts`](./src/symbol-table/readable-ids.ts) keeps them in the module's `buildInfo` with webpack and Rspack, and reads them back in every compilation's `finishModules`, child compilations included. With Rollup and Vite, the transform returns them as the module's `meta`, read back in `generateBundle`: unplugin lets a bundler's own `buildEnd` replace the plugin's. esbuild has no persistent cache, so they go to memory. Modules keep them in every build, because a later build can reuse their cache, but only builds that upload or dump the symbols collect them. On Rspack, only modules that pass the plugin's file filter are read, because reading a cached module's `buildInfo` is slow. The filter sees the module's own resource, so it leaves out a module that a cache kept from before a change to `include` or `exclude`, and one whose query an earlier loader changed so that the filter decides otherwise.
- Vite builds each worker with its own plugin instance, and adds the worker's code to the output of the build that imports it. So worker builds always collect their readable IDs for the build they run in, in `generateBundle`, even when the worker's plugin isn't set up to upload symbols. They go to a global, which the page's and the worker's plugins share even when they load different builds of the package. Worker builds don't upload symbols themselves: their output is only in the build they run in. A plugin instance that a build shares with its workers, against Vite's advice, counts as the build's, and since worker builds never write their output, only a Vite build that wrote its output generates symbols.
- A function whose readable ID no module kept, for instance because a bundler's cache dropped it, is left out of the symbols with a warning. A cache can also return modules that a version of the plugin from before the hashes instrumented: their function IDs are still readable IDs, which never match a hash because hashes have no `;`, so the symbols take them as they are.
- Each chunk's debug ID is read from the runtime bootstrap, when debug IDs are enabled, to record which chunks contain each file.

When changing instrumentation output, keep exactly one `$dd_probes` call at the start and one `$dd_throw` or `$dd_catch` call at the end of every instrumented function, anchored to the body's braces. [`src/symbolTable.integration.test.ts`](./src/symbolTable.integration.test.ts) checks the symbols on every bundler.

Known limitations:

- esbuild doesn't tell plugins whether it's watching, so its rebuilds always regenerate the table.
- In minified builds, the end line of an arrow function's expression body is the last line the minifier keeps mapped, which can be before the real end.
- Helpers that compilers inject, such as `_define_property`, have no original source, so they have no line range.
- On webpack and Rspack, files that reach the plugin without a source map from an earlier loader get shifted line numbers.
- The readable IDs are known to survive the caches of webpack 5.100, Rspack 1.4 and 2.3, and Rollup 3 and 4. Vite 6 and 8 have no persistent build cache. The persistent cache of Rspack 1.2 and 1.3 drops them, so their warm builds leave out the functions of cached modules. Other versions haven't been tested.
- On Rspack, reading the readable IDs back from modules that come from the persistent cache costs about 35 µs per module, so about 0.5 s per 15,000 instrumented modules, in builds that upload or dump the symbols. Rspack builds the JavaScript `buildInfo` of a cached module on first access.

## Consumer build canary

Canary targets build real consumer projects with local Datadog build plugins.
Each target defines its own build phases, package-linking strategy, output
locations, and validation checks.

To see the currently registered targets and the available command options, run:

```bash
yarn cli canary --help
```

Run every phase defined by a target with:

```bash
yarn cli canary <target>
```

Install the dependencies of both repositories first, or pass `--install` to
install the target's. A target may refuse to run when either checkout already
has a local package-link setup, so it cannot overwrite an existing development
environment.

Each phase builds three variants:

- `control`: Live Debugger disabled;
- `all-functions`: Live Debugger with its default options, which instrument
  anonymous functions such as inline callbacks too;
- `named-only`: Live Debugger with
  [`namedOnly: true`](./README.md#livedebuggernamedonly), which skips anonymous
  functions.

Only Live Debugger settings change between a target's builds. To select one
target-defined phase or use a non-default checkout, run:

```bash
yarn cli canary <target> --phase <phase> --root /path/to/checkout
```

For each phase, the result reports:

- wall-clock build duration, excluding the separate syntax-validation pass;
- total raw bytes across all emitted JavaScript files;
- total gzip bytes when each emitted JavaScript file is compressed separately;
- absolute and percentage differences between control and each instrumented
  variant.

Build order is permuted across runs to reduce systematic warm-cache bias. A
single duration difference is still noisy and should be interpreted as part of
a trend, not as a hard regression threshold.

The command writes a versioned JSON report to a timestamped temporary file and
prints its path. Use `--report /path/to/report.json` to choose an artifact path.
Generated assets are retained at target-defined locations for diagnosis.
Temporary package links and package export changes are reverted even when a
build fails.

The report records each repository's HEAD commit and whether its worktree was
dirty when the run started. The canary fails when a build or validation command
exits unsuccessfully, no JavaScript is emitted, emitted JavaScript does not
parse, the instrumented output lacks Live Debugger markers, or the plugin
reports an instrumentation or source-map error.

A failed run records where it failed and who most likely needs to act on it:

-   `stage` names the step, for example `setup` or
    `phase:app:all-functions:build`. A variant's steps are `build`, `output`
    (the build log checks), `artifacts`, `validate` and, with `--runtime`,
    `runtime`.
-   `failureKind` is `plugin` when the control build passed but an instrumented
    build failed, so Live Debugger is the suspect. It is `target` when the
    target, its install, the canary setup or its control build failed, so Live
    Debugger wasn't evaluated, and `interrupted` when the run was stopped. When
    an instrumented build fails before control has run, the canary still builds
    control to tell the two apart.
-   `failureKind` is `registry` instead of `target` when Datadog's npm mirror
    refused package versions that npm published less than 3 days ago. The
    mirror holds new versions back for 2 days, so a later run gets them. The
    canary reads the refused versions from the failed command's output and
    their publish dates from `https://registry.npmjs.org`. It then exits with
    code 75 instead of 1, and CI doesn't alert. If it can't confirm that every
    refused version is that new, the failure stays `target`.

### Fresh checkouts and CI

Each target declares its GitHub repository and the branch it tracks.
`canary-checkout` fetches only the tip commit of that branch into an empty
directory, then resolves the toolchain the checkout declares:

```bash
yarn cli canary-checkout <target> --root /tmp/canary-target --artifacts-dir /tmp/canary-artifacts
```

-   `--ref <branch-or-sha>` checks out something else. While upstream is broken,
    a target can temporarily pin a commit with `repository.pin`, whose reason
    links the tracking issue. `--ref` still overrides the pin.
-   Set `GH_TOKEN` to read a private repository. Git receives the token through
    environment variables, so it doesn't appear in command lines or logs.
-   `--existing` uses the checkout already in `--root` instead of fetching one,
    and only resolves its commit and toolchain. CI uses it for private targets:
    a job fetches them itself, so build-plugins code never holds their token.
-   The Node.js version comes from the checkout's `.nvmrc`, `.node-version` or
    `volta.node`, then from the target's `nodeVersion`. Aliases such as
    `lts/*` and partial versions resolve against
    `https://nodejs.org/dist/index.json`; set `CANARY_NODE_DIST_URL` to use a
    mirror. The package manager comes from `packageManager`.
-   The result is printed and, with `--artifacts-dir`, written to
    `toolchain.env` for the CI job to install.

Then run the canary on that checkout:

```bash
yarn cli canary <target> --root /tmp/canary-target --install --no-cleanup --artifacts-dir /tmp/canary-artifacts
```

`--install` installs the target's dependencies first and retries network
failures twice. `--no-cleanup` leaves the checkout's changes in place, which is
only appropriate for a disposable checkout. `--artifacts-dir` writes the report
to `report.json` and each command's output to a numbered file in
`logs/canary/`, next to `canary-checkout`'s `logs/checkout/`.

When either command fails with `--artifacts-dir`, it also writes
`slack-message.txt`: the failure kind, stage, error, commits and, in GitLab,
links to the job and pipeline. The CI notify job posts it as is.

### Page loads in Chrome

`--runtime` also loads each variant's build in headless Chrome and compares
how fast its pages load, for targets whose phases have a runtime spec. Unlike
the [runtime benchmark](#runtime-benchmark), which times single instrumented
calls in a small workload, this measures whole page loads of a real app.

```bash
yarn cli canary excalidraw --runtime
```

Chrome comes from `--runtime-chrome`, then `CANARY_CHROME_PATH`, then the first
`google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser` or
`chrome` on `PATH`. The canary starts it once before building, so a missing or
broken Chrome fails the run in seconds.

| Option | Default | Meaning |
| --- | --- | --- |
| `--runtime-repetitions` | `30` | Measured loads of each variant per page, cache state and CPU rate. At least 3. |
| `--runtime-cpu-throttling` | `1` | Comma-separated CPU slowdown factors, such as `1,4`. Each is its own condition. |
| `--runtime-network` | `40:10:20` | Download Mbps, upload Mbps and latency in ms for every load, or `none`. |
| `--runtime-lcp-settle-ms` | `8000` | A load ends once no new LCP candidate has appeared for this long... |
| `--runtime-max-wait-ms` | `40000` | ...or this long after navigation started. |

With 15 repetitions, Excalidraw's step took 13.5 minutes on a 16-core Linux
machine: 90 loads of about 9 seconds, most of it the LCP settle wait. The
default of 30 takes about 27 minutes and narrows the intervals by about 30%:
the canary runs on a schedule, so accuracy matters more than time. Each extra
CPU rate adds as much again, and loads at 4x take about a quarter longer. A
shorter settle wait saves time, but it cut the LCP of slower builds short when
it was tried.

CPU throttling defaults to none. In a run with both 1x and 4x, Excalidraw's
overheads in percent came out about the same at 4x, while the intervals were
wider relative to the effect, so 4x added time without adding accuracy.

How a run works:

-   Each variant's build is served from `127.0.0.1` on its own port, so
    variants never share cache entries. Files the target marks as hashed get
    `Cache-Control: public, max-age=31536000, immutable`, everything else
    `no-cache` with an `ETag`, and text is compressed with gzip, like a CDN
    serves a production build. The server keeps files in memory once read.
-   Two Chromes with throwaway profiles on disk run side by side. The cold one
    clears its HTTP cache, V8's code cache and the origin's storage before
    every load. The warm one visits each variant's pages twice before
    measuring, which fills its HTTP cache and makes V8 write its code cache,
    and never clears anything, like a returning visitor's browser. So cold and
    warm loads can interleave without priming in between.
-   Before measuring, every variant must load each page, control first. When
    one doesn't, the run fails at `phase:<phase>:<variant>:runtime`: a
    `plugin` failure when control loaded, a `target` failure otherwise. It
    fails the same way when a variant ends up with fewer than 3 successful
    loads in a condition, or when more than 10% of its loads in a condition
    fail: the slow loads are the likeliest to fail, so dropping many of them
    would make a variant look faster than it is. Below 10 repetitions, a
    single failed load is more than 10%.
-   Chrome itself failing fails the run at once as a `target` failure,
    instead of failing every load that follows. That's Chrome crashing, its
    DevTools connection breaking, Chrome not answering one of its own
    commands within 10 seconds, or a page failing to open or to be set up
    before it navigates, when no variant code has run yet.
-   Each repetition then loads every variant once per page, cache state and CPU
    rate, in a new order. The order and the bootstrap derive from the run ID,
    so a run ID reproduces them.
-   Service workers can't register, so the HTTP cache alone decides what a
    load fetches. That's the only script added to pages.
-   With `BLOCK_EXTERNAL_HOSTS_FLAG` in its spec's `chromeFlags`, as Excalidraw
    has, a target's pages can only reach `127.0.0.1`: every host name fails to
    resolve, so third-party fonts and services fail fast and the same way for
    every variant.

For each load, the report records:

-   `fcpMs` and `lcpMs`: First Contentful Paint and the last Largest
    Contentful Paint candidate, from the page's own performance entries.
-   `scriptMs`: JavaScript execution time over the whole load, settle wait
    included, from CDP's `Performance.getMetrics`.
-   `blockingBeforeLcpMs`: the blocking time of the Long Animation Frames that
    start before LCP. Each counts in full, so the frame LCP falls into adds
    its blocking time after LCP too.
-   `jsTransferBytes` and `jsDecodedBytes`: the scripts' bytes over the
    network, headers included, and once decoded, over the whole load. Bytes
    before LCP would give the slower variant a longer window. Only requests
    to the page's own origin count, so scripts from another host aren't
    measured. Warm loads transfer almost nothing.

A load fails when it errors, has no FCP or LCP, or its navigation or ready
selector doesn't finish within `--runtime-max-wait-ms`. Failed loads stay out
of the statistics. Waiting for LCP to settle stops at that limit and keeps the
last candidate. A page that doesn't answer a command within 5 seconds of that
limit, for example because a script loops, fails its load too.

The report's `runtime` section, `null` without `--runtime`, holds the settings
and one entry per phase with the Chrome version, the step's duration, the
pages, every load, and one entry in `conditions` per page, cache state (`cold`
or `warm`) and CPU rate. Each condition has, per variant, the number of
successful and failed loads and each metric's median, p75 and sample count,
and, per instrumented variant, a comparison of medians against control:
`delta` and `deltaPercent`, with 95% intervals from a bootstrap that resamples
each side 2,000 times. Intervals need 3 loads on each side, and percentages a
control median above 0.

Compare variants within a run only. Absolute timings depend on the machine
and on what else runs on it, so read them as trends.

Other caveats:

-   The server speaks HTTP/1.1, so loads use up to 6 connections per variant,
    where production CDNs use HTTP/2.
-   CPU throttling only slows the page's main thread. Chrome compiles large
    scripts on other threads, so throttling understates their cost.
-   Chrome only reports Long Animation Frames from version 123, and the
    blocking time is `null` before.
-   For Excalidraw, warm loads mostly save network time: V8's code cache is
    there, but script time is about the same as in cold loads, 216 against
    223 ms for control.

#### Adding a target

A phase opts in with a `runtime` spec:

-   `getServeRoot(root, variant)`: the directory served as the site root, the
    same one the phase builds into.
-   `immutablePaths`: a regular expression for the URL paths of hashed files.
-   `pages`: each page's `id`, a short stable name for reports and metric
    tags, its `path`, and `readySelector`, a CSS selector that is visible
    once the page has rendered.
-   `chromeFlags`: extra Chrome flags, for example
    `BLOCK_EXTERNAL_HOSTS_FLAG`.

#### The engine

The code in `packages/tools/src/commands/canary/runtime/` imports nothing but
Node.js built-ins and its own files, and only uses TypeScript syntax that
Node.js can strip. It launches Chrome itself with `--headless=new` and
`--remote-debugging-port=0`, talks the DevTools Protocol over Node's own
`WebSocket` and serves builds with `node:http`. So a job that can't install
packages can copy the directory and run it with Node.js 22.18 or later and a
Chrome binary:

```ts
import { findChrome, runRuntimeBenchmark } from './runtime/index.ts';
```

`runRuntimeBenchmark` also takes variants served elsewhere, by `origin`,
cookies to set before every navigation, and extra Chrome flags. Add
`"type": "module"` to the copy's `package.json` to keep Node.js from warning
that it reparses the files. `runtime/selfContained.test.ts` checks the imports
and runs a copy outside the repository.

A host must handle `SIGINT` and `SIGTERM` itself: abort the `signal` it passes
to `runRuntimeBenchmark`, which stops it during a load too, and wait for it to
return. Node.js runs no exit handlers when a signal kills it, so Chrome would
outlive the host otherwise. The canary's CLI does this.

#### Running it in CI

-   Chrome or Chromium must be installed. On a `node` Debian image,
    `apt-get install -y chromium fonts-liberation` provides `chromium` on
    `PATH`. Chrome then runs as root without its sandbox, which the canary
    turns off itself.
-   The step runs after the builds, with two Chromes that took about 600 MB
    together for Excalidraw. Plan for 2 CPUs and 2 GB of memory. Other jobs on
    the same machine add noise to the timings, so a dedicated runner gives
    tighter intervals.
-   Budget about 30 minutes per phase at the defaults, on top of the builds.

### Excalidraw target

The `excalidraw` target builds the public
[Excalidraw](https://github.com/excalidraw/excalidraw) app (`excalidraw-app`)
with Vite. By default it expects a checkout next to this repository, with its
dependencies installed. Excalidraw pins pnpm through its `packageManager`
field, so `pnpm` must honor that field in its checkout, for example through
Corepack:

```bash
git clone https://github.com/excalidraw/excalidraw.git ../excalidraw
(cd ../excalidraw && pnpm install --frozen-lockfile)
yarn cli canary excalidraw
```

Setup packs `@datadog/vite-plugin`, installs the tarball and the Live Debugger
Babel peer dependencies into the checkout, and generates
`excalidraw-app/vite.config.live-debugger-canary.mjs`, which wraps the app's
Vite config. Instrumentation pushes the app's main chunk past its service-worker
precache limit, so setup also downgrades that `vite-plugin-pwa` error to a
warning in every variant. Cleanup restores `package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml` and the Vite config, then reinstalls the checkout's
dependencies. Builds are written to `excalidraw-app/build/live-debugger-canary/`.

With `--runtime`, the canary loads the app's start page, `home`, which shows the
welcome screen on an empty scene, and waits for its interactive canvas. Vite's
`assets/` and the fonts are cached for a year, as excalidraw.com caches fonts.
Excalidraw's fonts and services are on other hosts, so the app falls back to
system fonts. Allowing those hosts gave the same differences between variants
in a test run, with wider intervals: the first loads waited on the font CDN.
Its stylesheet also asks for fonts that the build doesn't contain, which shows
as 4 `failedRequests` per load in every variant.

### Mastodon target

The `mastodon` target builds the web frontend of the public
[Mastodon](https://github.com/mastodon/mastodon) server with Vite 8, which
bundles with Rolldown. Building the frontend needs Node.js and Yarn only, not
Ruby. By default the target expects a checkout next to this repository, with its
dependencies installed. Mastodon pins Yarn 4 through its `packageManager` field,
so `yarn` must honor that field in its checkout:

```bash
git clone --depth 1 https://github.com/mastodon/mastodon.git ../mastodon
(cd ../mastodon && yarn install --immutable)
yarn cli canary mastodon
```

Setup packs `@datadog/vite-plugin`, installs the tarball and the Live Debugger
Babel peer dependencies into the checkout, and generates
`vite.config.live-debugger-canary.mjs`, which wraps Mastodon's unmodified Vite
config. Cleanup restores `package.json` and `yarn.lock`, then reinstalls the
checkout's dependencies. Every variant is a production build, written to
`build/live-debugger-canary/`.

### Chatwoot target

The `chatwoot` target builds the web frontend of the public
[Chatwoot](https://github.com/chatwoot/chatwoot) app, a Vue 3 app, with Vite 6.
Building the frontend needs Node.js and pnpm only, not Ruby. By default the
target expects a checkout next to this repository, with its dependencies
installed. Chatwoot pins pnpm 10 through its `packageManager` field, so `pnpm`
must honor that field in its checkout, for example through Corepack:

```bash
git clone --depth 1 --branch develop https://github.com/chatwoot/chatwoot.git ../chatwoot
(cd ../chatwoot && pnpm install --frozen-lockfile)
yarn cli canary chatwoot
```

Setup packs `@datadog/vite-plugin`, installs the tarball and the Live Debugger
Babel peer dependencies into the checkout, and generates
`vite.config.live-debugger-canary.mjs`, which wraps Chatwoot's unmodified Vite
config. Live Debugger doesn't instrument `.vue` files by default, so the
generated config adds `.vue` to `liveDebugger.fileExtensions`, and the canary
fails when an instrumented build has no function from a `.vue` file. Function
IDs don't say which file a function is in, so each instrumented build writes
its symbols to `live-debugger-symbols.json`, next to its output directory,
through `DD_LIVE_DEBUGGER_SYMBOLS_PATH`, and the canary looks for a `.vue` file
in them. Unlike the other targets, Chatwoot's instrumented build times include
generating the symbols, as builds that upload them do. That takes about a
second. Cleanup restores `package.json` and `pnpm-lock.yaml`, then reinstalls
the checkout's dependencies. Every variant is a production build, written to
`public/vite-live-debugger-canary/`, which Chatwoot's `.gitignore` covers.
Chatwoot's Vite config uses `vite-plugin-ruby`, which ignores `--outDir`, so
each build sets `VITE_RUBY_PUBLIC_DIR` instead. It leaves
`VITE_RUBY_PUBLIC_OUTPUT_DIR` at `vite` in every variant, as in Chatwoot's
production build: the plugin puts it in the asset URLs, which would otherwise
change the size of the output.

## Runtime benchmark

The opt-in browser benchmark measures the dormant runtime overhead added by Live Debugger instrumentation. It compares instrumented code against equivalent uninstrumented code, back-to-back in the same browser session, with the real Browser Debugger SDK loaded but dormant (no active probes).

### Running it

Run it locally with:

```bash
yarn workspace @dd/tests bench:live-debugger:runtime
```

For a faster loop, pass a browser project:

```bash
yarn workspace @dd/tests bench:live-debugger:runtime --project chrome
```

The terminal output prints one row per browser and workload. The `Throw` rows get their own table, below the `Tiny` and `Hot` rows, because their numbers are orders of magnitude larger. The PR comment splits its tables the same way. Browser projects run serially to reduce CPU contention. The benchmark uses one fixed bundler so the report focuses on runtime overhead, not on bundler-to-bundler differences.

### What it measures

In this benchmark, a **workload** is a small, repeatable piece of JavaScript chosen to exercise a particular runtime shape. It is not a complete application or a traffic profile. The harness repeats the code enough times to measure it reliably, then reports the result per instrumented function call. The workload names describe how the code is used, not the size of the application.

Each sample measures three variants:

- **baseline**: the uninstrumented workload.
- **control**: the same baseline function measured a second time. This is an A/A diagnostic for timing noise in the benchmark apparatus.
- **instrumented**: the same workload after Live Debugger instrumentation, with the real Browser Debugger SDK loaded but dormant (no active probes).

The reporter estimates overhead from `instrumented - control`. That direct paired difference avoids the old correlated-interval comparison against the shared baseline sample. The `control - baseline` result is still shown as the A/A diagnostic; it should be centered around zero if the browser session is quiet enough to trust.

There are three workloads because one number cannot describe every runtime shape:

- **Tiny** calls one very small instrumented function. It is the best row for answering: "what is the smallest cost we can measure for one dormant instrumented call?" Since the function does almost no work, its baseline time is tiny too. That means a small nanosecond cost can look like a large percentage.
- **Hot** runs an uninstrumented loop that calls a small instrumented kernel many times. It is the best row for answering: "what happens when an instrumented function sits on a hot path?" This row includes the cost of the dormant hooks and any optimizer disruption from the instrumented function shape, such as losing an inlining opportunity.
- **Throw** calls one instrumented function that throws every time, from an uninstrumented caller that catches the error. It is the best row for answering: "what does it cost when an exception passes through a dormant instrumented function?" The instrumented function catches the exception and throws it again, so it is thrown twice, and throwing is slow in all major engines. Expect this row to read in hundreds or thousands of nanoseconds. The cost is paid per throw and per instrumented function the exception passes through, so it matters for code that throws as part of normal control flow, not for code that rarely throws.

Read `Tiny` and `Hot` together. `Tiny` shows the minimum cost and the measurement floor. `Hot` shows the repeated-call hot-path cost. If `Hot` is higher than `Tiny` in nanoseconds per call, the gap is the extra cost from the hot-path shape in this benchmark. If `Tiny` is higher in percentage, that usually means the denominator is much smaller, not that `Tiny` has a larger absolute cost.

Real applications contain a mixture of these shapes. An instrumented function called occasionally is closer to the concern measured by `Tiny`; a small helper called repeatedly from a rendering, event-processing, or data-processing loop is closer to `Hot`. A function that throws as part of normal control flow, such as a validator whose caller catches the error, is closer to `Throw`. An application itself is therefore not "Tiny," "Hot," or "Throw." These rows are controlled reference points, not predictions of whole-application slowdown. The real impact also depends on how many instrumented functions run, how often they run, how much useful work surrounds each call, and how the browser optimizes that code. In practice, frequently executed paths deserve the most attention because even a small per-call cost can accumulate there.

### How to interpret the results

Start with three columns:

- **per-call overhead upper**: the headline number. It is the conservative upper bound for dormant overhead per instrumented function call, reported in nanoseconds.
- **quality**: whether the row is safe to read. `clean` means use the row, `caution` means it is usable but worth rerunning if the number matters, and `unreliable` means rerun before drawing conclusions.
- **overhead upper**: the same result as a workload-level percentage. Use this as context, not as the main comparison between `Tiny` and `Hot`.

Prefer the nanosecond number when comparing workloads. It puts `Tiny` and `Hot` on the same per-call scale. The percentage can look inverted because it divides by the workload's baseline time. `Tiny` does almost no work, so a small absolute cost can become a large percentage. `Hot` does more baseline work, so a larger absolute cost can still be a smaller percentage. `Throw` divides by the cost of an uninstrumented throw, so its percentage says how much slower a throw becomes, not how much slower the function is when it returns normally.

Example: if `Tiny` reports `<= 1.5 ns` and `Hot` reports `<= 5.0 ns`, the benchmark is saying the hot-path shape costs more per instrumented call. If those same rows report `Tiny <= 40%` and `Hot <= 5%`, that does not contradict the nanosecond result. It only means `Tiny` started from a much smaller baseline.

The other diagnostic columns explain why a row got its `quality` verdict:

- **95% CI**: the signed estimate range for `instrumented - control`. If it sits near zero, the overhead was too small to resolve clearly.
- **A/A diag**: `control - baseline`. This is the benchmark checking itself by timing the baseline code twice. A small value is fine; a value as large as the measured effect means the browser session was noisy.
- **Block CI** and **acf(1)**: checks for timing drift across samples. If the block interval tells the same story as the main interval, the row is usually fine even when `acf(1)` is non-zero.
- **Samples**: how many samples were recorded, plus trimming and outlier diagnostics. A few outliers are expected in browser timing. The row only becomes suspect when one side has enough outliers to survive the 20% trim.

The benchmark treats tiny "speed-ups" as measurement noise. Instrumentation only adds work, but separate baseline and instrumented bundles can land in slightly different code layouts. Below about `0.5 ns/call`, that layout noise is roughly the same size as the effect being measured, so the row is reported as clean but unresolved rather than as a real speed-up.

### Methodology

The benchmark tries to make each browser comparison fair and repeatable:

- It serves the page with cross-origin isolation headers so `performance.now()` has better precision.
- It warms up each workload before measuring, then calibrates the batch size, then warms up again with the calibrated size.
- It calibrates against the slowest variant. This keeps the slow instrumented batches from becoming much longer than the baseline batches, which would make the run more vulnerable to JIT warm-up or thermal drift.
- It grows the batch size proportionally toward the target, with a small margin to limit calibration overshoot.
- It records `baseline`, `control`, and `instrumented` back-to-back in rotating forward/reverse order. That keeps each variant from always running first, middle, or last.
- It rounds the sample count to a full counterbalancing period, `2 * variantCount`, so every timing position is represented evenly.

The reported point estimate is a trimmed mean of `instrumented - control`: the benchmark drops the noisiest 20% on each side and averages the middle. Confidence intervals are bootstrapped from the same paired samples. The percentage column uses the same paired data, but divides by the baseline workload time.

The benchmark uses the real published Browser Debugger SDK, loaded in a dormant state with no active probes, so the measured runtime path matches what ships.

The code uses more specific statistical machinery than this section describes, but the practical rule is simple: trust `clean` rows, rerun `unreliable` rows, and compare `Tiny` and `Hot` primarily on `per-call overhead upper`.

### Caveats

Do not compare absolute timings across unrelated machines. Treat the report as a back-to-back comparison from one browser session.

The benchmark builds separate baseline and instrumented bundles. That is necessary for the comparison, but it also means the browser may lay out or optimize the two bundles slightly differently. The A/A diagnostic can catch noise in the baseline path, but it cannot see every instrumented-bundle-specific effect. This is why `Tiny` and `Hot` should be read as a bracket rather than as one universal overhead number.

`Tiny` is close to the measurement floor on fast engines. A tiny negative result, especially below about `0.5 ns/call`, should be read as "too small to resolve", not as instrumentation making code faster.

Browser timings can be spiky or coarsely quantized. The trimmed mean handles ordinary spikes, and the `outliers` reason appears only when the spike pattern is large enough to threaten the estimate. If a row says `unreliable (outliers)`, rerun before trusting it.

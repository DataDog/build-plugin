# Live Debugger Transformation Examples <!-- #omit in toc -->

This page catalogs the before/after output of the Live Debugger transform for a range of
function shapes and edge cases. For an overview of how the instrumentation works, see the
plugin's [How it works](./README.md#how-it-works) section.

A few conventions used throughout:

-   The injected globals (`$dd`, and `$dc` with [Exception Replay](#exception-replay)) are provided by the Browser Debugger SDK at runtime — see [Runtime requirements](./README.md#runtime-requirements).
-   `globalThis.$dd?.<id>` and `globalThis.$dc?.<id>` use the function's 12-character identifier ID (see [Function IDs](#function-ids)).
-   Examples show the default ES2020 optional-chaining output (`?.`); on build targets that don't preserve optional chaining, the plugin emits an equivalent ES2015 `&&` fallback.
-   The per-function locals carry a numeric suffix (`$dd_p0`, and `$dd_rv0` only when a non-atomic return expression needs a temporary); the index increments for each instrumented function in a file.
-   The captured-arguments object literal (e.g. `{a, b}`) is passed to `globalThis.$dd?.<id>?.(...)` when the function has parameters, and is evaluated only when a probe is active for that function so dormant calls allocate nothing. Exit hooks only receive reassigned parameters again (merged with in-scope locals into one `frame` object; see [Reassigned parameters](#reassigned-parameters)).
-   Indentation below is reformatted for readability; the real output preserves the original source layout.

## Table of content <!-- #omit in toc -->

<!-- #toc -->
-   [Block-body function](#block-body-function)
-   [Arrow function with expression body](#arrow-function-with-expression-body)
-   [Arrow returning an object literal](#arrow-returning-an-object-literal)
-   [Function with no parameters](#function-with-no-parameters)
-   [Function with no parameters but local variables](#function-with-no-parameters-but-local-variables)
-   [Function with no return value](#function-with-no-return-value)
-   [Bare return and early exit](#bare-return-and-early-exit)
-   [Multiple returns](#multiple-returns)
-   [Exhaustive if and else returns](#exhaustive-if-and-else-returns)
-   [Returns before a local declaration](#returns-before-a-local-declaration)
-   [Reassigned parameters](#reassigned-parameters)
-   [Functions inside a derived class constructor](#functions-inside-a-derived-class-constructor)
-   [Arrow inside a super call argument](#arrow-inside-a-super-call-argument)
-   [Arrow whose body is a super call](#arrow-whose-body-is-a-super-call)
-   [Function expressions keep their own this](#function-expressions-keep-their-own-this)
-   [Arrows at the top level of an ES module](#arrows-at-the-top-level-of-an-es-module)
-   [Exception Replay](#exception-replay)
-   [Function IDs](#function-ids)
-   [What is not instrumented](#what-is-not-instrumented)
<!-- #toc -->

## Block-body function

The most common shape: parameters, a local variable, and an explicit `return`. Because `sum` is an
atomic identifier, no `$dd_rv0` temporary is needed; the value is passed directly to the callable
invocation handle `$dd_p0` alongside in-scope locals (`{sum}`).

```js
// Before
function add(a, b) {
    const sum = a + b;
    return sum;
}

// After
function add(a, b) {
    let $dd_p0 = globalThis.$dd?.xaJfrIYCfKs0?.({a, b}, this);
    try {
        const sum = a + b;
        return $dd_p0 ? $dd_p0(sum, {sum}) : sum;
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Arrow function with expression body

An arrow with a non-atomic expression body is rewritten into a block body. The original expression
is assigned to `$dd_rv0` so it is evaluated once, reported when a probe is active, and returned.

```js
// Before
const double = (x) => x * 2;

// After
const double = (x) => {
    let $dd_p0 = globalThis.$dd?.dyiQiEpxdVBK?.({x}, this), $dd_rv0;
    try {
        return ($dd_rv0 = x * 2, $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
};
```

## Arrow returning an object literal

When the expression body is a parenthesized object literal, the wrapping parentheses are
removed as the body becomes a block.

```js
// Before
const getObj = (x) => ({key: x});

// After
const getObj = (x) => {
    let $dd_p0 = globalThis.$dd?.Yri6hvHocEnt?.({x}, this), $dd_rv0;
    try {
        return ($dd_rv0 = {key: x}, $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
};
```

## Function with no parameters

With no parameters, `0` is passed as a placeholder for `args` before the receiver (`this`).

```js
// Before
function getTime() {
    return Date.now();
}

// After
function getTime() {
    let $dd_p0 = globalThis.$dd?.yGqHgIvH8A_h?.(0, this), $dd_rv0;
    try {
        return ($dd_rv0 = Date.now(), $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Function with no parameters but local variables

When there are no parameters but there are locals to capture, entry still passes `0` for `args`,
and the captured locals (`{now}`) follow the return value. Because `now` is an atomic identifier,
no `$dd_rv0` temporary is emitted.

```js
// Before
function getTime() {
    const now = Date.now();
    return now;
}

// After
function getTime() {
    let $dd_p0 = globalThis.$dd?.yGqHgIvH8A_h?.(0, this);
    try {
        const now = Date.now();
        return $dd_p0 ? $dd_p0(now, {now}) : now;
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Function with no return value

A function that never returns a value still reports its exit: a trailing `$dd_p0?.()` call is
injected before the closing brace.

```js
// Before
function log(msg) {
    console.log(msg);
}

// After
function log(msg) {
    let $dd_p0 = globalThis.$dd?.YmERr3fynJQ3?.({msg}, this);
    try {
        console.log(msg);
        $dd_p0?.();
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Bare return and early exit

A bare `return;` (no argument) is rewritten to `return $dd_p0?.();` (which evaluates to `undefined`
whether active or dormant). A trailing report is also added for the implicit fall-through exit.

```js
// Before
function earlyExit(x) {
    if (!x) {
        return;
    }
    console.log(x);
}

// After
function earlyExit(x) {
    let $dd_p0 = globalThis.$dd?.hwAIoqwwRqlD?.({x}, this);
    try {
        if (!x) {
            return $dd_p0?.();
        }
        console.log(x);
        $dd_p0?.();
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

Because `return $dd_p0?.();` stays a single statement, a brace-less `if (!x) return;` doesn't need
extra braces in ES2020 mode:

```js
// Before
if (!x) return;

// After
if (!x) return $dd_p0?.();
```

## Multiple returns

Every `return` statement is wrapped independently. Non-atomic return expressions (like `x * -1`) use
`$dd_rv0`, while atomic identifiers (like `x`) skip it.

```js
// Before
function abs(x) {
    if (x < 0) {
        return x * -1;
    }
    return x;
}

// After
function abs(x) {
    let $dd_p0 = globalThis.$dd?.zB5hW9WJusv4?.({x}, this), $dd_rv0;
    try {
        if (x < 0) {
            return ($dd_rv0 = x * -1, $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
        }
        return $dd_p0 ? $dd_p0(x) : x;
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Exhaustive if and else returns

When control-flow analysis proves every path returns or throws, no trailing `$dd_p0?.()` is
appended. Numeric literals (`1`, `-1`) are atomic, so no `$dd_rv0` temporary is emitted.

```js
// Before
function sign(x) {
    if (x > 0) {
        return 1;
    } else {
        return -1;
    }
}

// After
function sign(x) {
    let $dd_p0 = globalThis.$dd?.JNnKFv1kokw8?.({x}, this);
    try {
        if (x > 0) {
            return $dd_p0 ? $dd_p0(1) : 1;
        } else {
            return $dd_p0 ? $dd_p0(-1) : -1;
        }
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Returns before a local declaration

Local capture respects scope: only variables that are already declared (and not in their
temporal dead zone) at the exit point are captured. The early `return 1` captures nothing,
while the later `return later` captures `{later}`.

```js
// Before
function f(flag) {
    if (flag) {
        return 1;
    }
    const later = 2;
    return later;
}

// After
function f(flag) {
    let $dd_p0 = globalThis.$dd?.UrdSslc795_o?.({flag}, this);
    try {
        if (flag) {
            return $dd_p0 ? $dd_p0(1) : 1;
        }
        const later = 2;
        return $dd_p0 ? $dd_p0(later, {later}) : later;
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
}
```

## Reassigned parameters

When a function may give a parameter a new value, only the reassigned parameters are included in
the exit `frame` object (alongside any in-scope locals) and passed to `$ddt`. The SDK partitions
`frame` keys against the entry arguments so the snapshot shows their updated values at exit. Any
assignment to a parameter counts, including in a nested function; any mention of `arguments` or
`eval` includes all parameters at exit.

```js
// Before
function clamp(value, max) {
    if (value > max) {
        value = max;
    }
    return value;
}

// After
function clamp(value, max) {
    let $dd_p0 = globalThis.$dd?.auiOKBKAwnIy?.({value, max}, this);
    try {
        if (value > max) {
            value = max;
        }
        return $dd_p0 ? $dd_p0(value, {value}) : value;
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e, {value}), $dd_e; }
}
```

## Functions inside a derived class constructor

In a derived constructor (a class that `extends` another), `this` is not available until
`super()` has run. For functions defined in that scope, the plugin cannot reference `this`
directly for the receiver. Instead it declares a `$dd_t` alias at the top of the constructor,
captures the receiver by wrapping the `super(...)` call as `($dd_t = super(...))`, and uses
`$dd_t` instead of `this` in the instrumentation. Because `$dd_t` is only set once `super()`
returns, the exit hooks get it again, as their last argument (with `0` placeholders for omitted
arguments before it).

The constructor itself is never instrumented (see [What is not instrumented](#what-is-not-instrumented)),
and the user's own `this.props` inside the function body is left untouched — only the receiver
passed to the instrumentation helpers uses the `$dd_t` alias.

```js
// Before
class Button extends Component {
    constructor(props) {
        const handleClick = () => this.props.onClick();
        super(props);
        this.handleClick = handleClick;
    }
}

// After
class Button extends Component {
    constructor(props) {
        let $dd_t;
        const handleClick = () => {
            let $dd_p0 = globalThis.$dd?.K3yrUWrvKaka?.(0, $dd_t), $dd_rv0;
            try {
                return ($dd_rv0 = this.props.onClick(), $dd_p0 ? $dd_p0($dd_rv0, 0, $dd_t) : $dd_rv0);
            } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e, 0, $dd_t), $dd_e; }
        };
        ($dd_t = super(props));
        this.handleClick = handleClick;
    }
}
```

## Arrow inside a super call argument

An arrow nested in the `super(...)` argument is instrumented with the `$dd_t` receiver, and the
surrounding `super(...)` call is wrapped to capture the receiver. This arrow is anonymous, so the
symbols name it `<anonymous>`.

```js
// Before
class Widget extends Base {
    constructor(items) {
        super(items.map((x) => x * 2));
    }
}

// After
class Widget extends Base {
    constructor(items) {
        let $dd_t;
        ($dd_t = super(items.map((x) => {
            let $dd_p0 = globalThis.$dd?.rDIYMefinarE?.({x}, $dd_t), $dd_rv0;
            try {
                return ($dd_rv0 = x * 2, $dd_p0 ? $dd_p0($dd_rv0, 0, $dd_t) : $dd_rv0);
            } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e, 0, $dd_t), $dd_e; }
        })));
    }
}
```

## Arrow whose body is a super call

When the arrow's own expression body is the `super(...)` call, the receiver capture is folded
into the return-value assignment: `$dd_rv0 = ($dd_t = super(args))`.

```js
// Before
class Widget extends Base {
    constructor(args) {
        const init = () => super(args);
        init();
    }
}

// After
class Widget extends Base {
    constructor(args) {
        let $dd_t;
        const init = () => {
            let $dd_p0 = globalThis.$dd?.qR0gHk13nGXM?.(0, $dd_t), $dd_rv0;
            try {
                return ($dd_rv0 = ($dd_t = super(args)), $dd_p0 ? $dd_p0($dd_rv0, 0, $dd_t) : $dd_rv0);
            } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e, 0, $dd_t), $dd_e; }
        };
        init();
    }
}
```

## Function expressions keep their own this

Unlike arrows, a non-arrow `function` expression has its own `this` binding, so even inside a
derived constructor it is instrumented with `this` (no `$dd_t` alias, and the constructor's
`super(...)` is left untouched).

```js
// Before
class Widget extends Base {
    constructor(items) {
        const double = function(x) { return x * 2; };
        super(items.map(double));
    }
}

// After
class Widget extends Base {
    constructor(items) {
        const double = function(x) {
            let $dd_p0 = globalThis.$dd?.z25gu_sUKh4s?.({x}, this), $dd_rv0;
            try {
                return ($dd_rv0 = x * 2, $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
            } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
        };
        super(items.map(double));
    }
}
```

## Arrows at the top level of an ES module

Rollup and Vite warn about `this` at the top level of a module, where it's `undefined`. In their
builds, arrow functions there omit the trailing `self` argument instead of passing `this`.
Files without module syntax, such as `import` or `export`, keep `this`, as do modules where
Rollup's `context` or `moduleContext` option gives it another value.

```js
// Before
export const double = (x) => x * 2;

// After
export const double = (x) => {
    let $dd_p0 = globalThis.$dd?.dyiQiEpxdVBK?.({x}), $dd_rv0;
    try {
        return ($dd_rv0 = x * 2, $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
    } catch ($dd_e) { throw $dd_p0?.$ddt($dd_e), $dd_e; }
};
```

## Exception Replay

With [`exceptionReplay`](./README.md#livedebuggerexceptionreplay), the catch block calls
`globalThis.$dc?.<id>` instead of `$dd_p0?.$ddt`. It runs for every exception that leaves the
function, whether or not a probe is active, so it receives the error, invocation handle, full
arguments, and `this`, and forwards the exception to any active probe on the handle. The rest of
the instrumentation is the same as without Exception Replay.

```js
// Before
function add(a, b) {
    const sum = a + b;
    return sum;
}

// After
function add(a, b) {
    let $dd_p0 = globalThis.$dd?.xaJfrIYCfKs0?.({a, b}, this);
    try {
        const sum = a + b;
        return $dd_p0 ? $dd_p0(sum, {sum}) : sum;
    } catch ($dd_e) { throw globalThis.$dc?.xaJfrIYCfKs0?.($dd_e, $dd_p0, {a, b}, this), $dd_e; }
}
```

A function without parameters passes `0` in place of the arguments:

```js
// Before
function getTime() {
    return Date.now();
}

// After
function getTime() {
    let $dd_p0 = globalThis.$dd?.yGqHgIvH8A_h?.(0, this), $dd_rv0;
    try {
        return ($dd_rv0 = Date.now(), $dd_p0 ? $dd_p0($dd_rv0) : $dd_rv0);
    } catch ($dd_e) { throw globalThis.$dc?.yGqHgIvH8A_h?.($dd_e, $dd_p0, 0, this), $dd_e; }
}
```

## Function IDs

`globalThis.$dd?.<id>` and `globalThis.$dc?.<id>` use the function's ID as a property name. It's
opaque: the [symbols](./README.md#symbol-upload) that the plugin uploads say which function each
ID stands for, in which file and on which lines.

A function keeps its ID across builds when the code around it changes, because the ID doesn't
depend on line numbers. It gets a new ID when it's renamed, or moved to another file, function,
or class. It can also get a new one when a function with the same name, or another anonymous
function, is added before it in the same scope.

## What is not instrumented

Some functions are skipped regardless of the before/after patterns above:

-   **Generators** (`function*`) and **class constructors** are always skipped — see [Skipped function types](./README.md#skipped-function-types).
-   Functions marked with the `// @dd-no-instrumentation` comment when [`honorSkipComments`](./README.md#livedebuggerhonorskipcomments) is enabled.
-   Function kinds excluded via [`liveDebugger.functionTypes`](./README.md#livedebuggerfunctiontypes), and anonymous functions when [`liveDebugger.namedOnly`](./README.md#livedebuggernamedonly) is `true`.
-   Whole files are skipped before parsing when they contain no function syntax, or when they reference unsupported virtual imports (for example `?worker`, `?sprite`, `@css-module:`, or `dynamic!` specifiers).

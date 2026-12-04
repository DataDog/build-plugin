// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export type ReactOptions = {
    enable?: boolean;
    include?: (string | RegExp)[];
    exclude?: (string | RegExp)[];
    // Prefix hashed into component IDs, so separate apps on one page get distinct IDs.
    // Defaults to `metadata.service`.
    namespace?: string;
    // Async functions outside components (store actions, API helpers) inherit their caller's
    // component context across awaits. Opt-in: it instruments every async function in app code.
    asyncContext?: boolean;
    catalogue?: {
        // Where to write the catalogue. Keep it out of the deployed output: it holds source names.
        outputFile?: string;
        // Upload to `DD_REACT_CATALOGUE_INTAKE_URL` after the build. Defaults to true.
        upload?: boolean;
    };
};

export type ReactOptionsWithDefaults = {
    include: (string | RegExp)[];
    exclude: (string | RegExp)[];
    namespace: string;
    asyncContext: boolean;
    service: string;
    version: string;
    catalogue: {
        outputFile: string;
        upload: boolean;
    };
};

// 1-based line, 0-based column, in the original source when a source map is available.
export type SourcePosition = [line: number, column: number];
export type SourceRange = [start: SourcePosition, end: SourcePosition];

export type ComponentKind = 'function' | 'class' | 'memo' | 'forwardRef';

export type CatalogueComponent = {
    id: string;
    name: string;
    // Whether the name was inferred from the file name (anonymous default exports).
    inferred_name: boolean;
    kind: ComponentKind;
    file: string;
    loc: SourceRange | null;
    export: string | null;
    // Static facts about the component body: hooks called, components rendered, contexts read.
    hooks: string[];
    renders: string[];
    contexts: string[];
    // Package name, for components from another package than the app's (a design system).
    library?: string;
};

export type CatalogueSymbol = {
    id: string;
    name: string;
    file: string;
    loc: SourceRange | null;
    library?: string;
};

export type ModuleEntries = {
    components: CatalogueComponent[];
    hooks: CatalogueSymbol[];
    contexts: CatalogueSymbol[];
};

// A leaf route: its full path pattern and the components it renders, from the root route down.
export type CatalogueRoute = {
    path: string;
    chain: string[];
    // The route, or one above it, loads its component lazily.
    lazy?: true;
    // The leaf route's own component couldn't be resolved: the chain ends above it.
    unresolved?: true;
};

export type Catalogue = {
    schema: number;
    build_id: string;
    service: string;
    version: string;
    namespace: string;
    plugin: string;
    // The repository and commit built, when the build plugins' git data is available. Not part of
    // the build ID.
    git?: { repository_url: string; hash: string };
    components: CatalogueComponent[];
    hooks: CatalogueSymbol[];
    contexts: CatalogueSymbol[];
    routes: CatalogueRoute[];
};

// A component's or hook's code in an emitted chunk: `[start, end, id]`, as UTF-16 offsets into the
// chunk's code, `end` exclusive. Ranges nest when components are declared inside other functions.
export type CodeRange = [start: number, end: number, id: string];

export type ChunkRanges = {
    // Path relative to the output directory, as served.
    file: string;
    length: number;
    // Offset of each line's first character, to map stack frames' `line:column`.
    line_starts: number[];
    ranges: CodeRange[];
};

// `react-ranges.json`, next to the catalogue. Builds that share a catalogue share its build ID and
// can each upload their own chunks' ranges.
export type Ranges = {
    schema: number;
    build_id: string;
    service: string;
    version: string;
    chunks: ChunkRanges[];
};

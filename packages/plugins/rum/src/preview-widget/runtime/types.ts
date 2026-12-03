// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export type ViewBaseline = {
    sessions?: number;
    lcp_p75_ms?: number;
    inp_p75_ms?: number;
    cls_p75?: number;
    // Initial page loads only.
    loading_time_p75_ms?: number;
    ttfb_p75_ms?: number;
    fcp_p75_ms?: number;
    initial_loads?: number;
    lighthouse?: {
        a11y?: number;
        // Absent when the production report couldn't be read; the widget then shows the score only.
        failingAudits?: string[];
        auditedAt?: string;
        testId?: string;
        resultId?: string;
    };
};

export type Baseline = {
    service?: string;
    env?: string;
    window?: string;
    generatedAt?: string;
    views: Record<string, ViewBaseline>;
};

// The subset of a RUM view event the widget reads. Durations are in nanoseconds.
export type RumViewEventLike = {
    type: 'view';
    session?: { id?: string };
    view: {
        id: string;
        name?: string;
        url?: string;
        loading_type?: string;
        loading_time?: number;
        first_byte?: number;
        first_contentful_paint?: number;
        largest_contentful_paint?: number;
        interaction_to_next_paint?: number;
        cumulative_layout_shift?: number;
        error?: { count?: number };
        performance?: {
            lcp?: { target_selector?: string; resource_url?: string };
            inp?: { target_selector?: string; duration?: number };
            cls?: { target_selector?: string; score?: number };
        };
    };
};

// The subset of a RUM resource event the widget reads. Durations are in nanoseconds.
export type RumResourceEventLike = {
    type: 'resource';
    view?: { id?: string };
    resource: {
        type?: string;
        url?: string;
        duration?: number;
        size?: number;
        encoded_body_size?: number;
        decoded_body_size?: number;
        transfer_size?: number;
        delivery_type?: string;
    };
};

export type LiveResource = {
    url: string;
    type: string;
    durationMs?: number;
    // Undefined when the browser hides sizes (cross-origin without Timing-Allow-Origin).
    decodedBytes?: number;
    transferBytes?: number;
    cached: boolean;
};

export type LiveView = {
    id: string;
    name: string;
    // The SDK measures LCP only for `initial_load` views.
    loadingType?: string;
    lcpMs?: number;
    inpMs?: number;
    cls?: number;
    loadingTimeMs?: number;
    ttfbMs?: number;
    fcpMs?: number;
    lcpTarget?: string;
    lcpResource?: string;
    inpTarget?: string;
    clsTarget?: string;
    errorCount: number;
};

export type AxeViolation = {
    id: string;
    help?: string;
    nodes: Array<{ target: unknown[] }>;
};

export type AxeLike = {
    run: (
        context: unknown,
        options: Record<string, unknown>,
    ) => Promise<{ violations: AxeViolation[] }>;
};

export type AuditFinding = {
    id: string;
    help: string;
    selectors: string[];
    isNew: boolean;
};

export type PreviewWidgetRuntimeConfig = {
    // Commit sha the preview was built from.
    version: string;
    // Datadog site, used to build explorer links.
    site: string;
    // Views with fewer production sessions show "no baseline".
    minSessions?: number;
    loadBaseline: () => Promise<unknown>;
    loadAxe: () => Promise<AxeLike>;
    // How long to wait for the RUM SDK before showing "SDK not found".
    sdkTimeoutMs?: number;
    // Set by dev servers that serve unbundled modules, so the Run tab can say sizes aren't representative.
    devServer?: boolean;
};

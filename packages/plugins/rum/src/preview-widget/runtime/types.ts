// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

export type ViewBaseline = {
    sessions?: number;
    lcp_p75_ms?: number;
    inp_p75_ms?: number;
    cls_p75?: number;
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

export type LiveView = {
    id: string;
    name: string;
    // The SDK measures LCP only for `initial_load` views.
    loadingType?: string;
    lcpMs?: number;
    inpMs?: number;
    cls?: number;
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
};

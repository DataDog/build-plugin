// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type {
    AuditFinding,
    AxeViolation,
    Baseline,
    LiveResource,
    LiveView,
    RumResourceEventLike,
    RumViewEventLike,
    ViewBaseline,
} from './types';

export type Metric = 'lcp' | 'inp' | 'cls';
export type Severity = 'bad' | 'ok' | 'good';

// Relative change against the production p75 that flips the pill to bad or good.
export const DELTA_THRESHOLD = 0.1;
export const DEFAULT_MIN_SESSIONS = 100;

const NS_PER_MS = 1e6;

export const getSeverity = (live: number, base: number): Severity => {
    if (base <= 0) {
        return live > base ? 'bad' : 'ok';
    }
    const ratio = (live - base) / base;
    if (ratio > DELTA_THRESHOLD) {
        return 'bad';
    }
    if (ratio < -DELTA_THRESHOLD) {
        return 'good';
    }
    return 'ok';
};

const trimZero = (value: string) => value.replace(/\.0+$/, '');

export const formatMetric = (metric: Metric, value: number): string => {
    if (metric === 'cls') {
        return value === 0 ? '0' : value.toFixed(2);
    }
    if (metric === 'lcp' && value >= 1000) {
        return `${trimZero((value / 1000).toFixed(1))} s`;
    }
    return `${Math.round(value)} ms`;
};

// Always signed, so the delta reads without color.
export const formatDelta = (metric: Metric, live: number, base: number): string => {
    const diff = live - base;
    const sign = diff < 0 ? '-' : '+';
    const abs = Math.abs(diff);
    if (metric === 'cls') {
        return `${sign}${abs.toFixed(2)}`;
    }
    if (metric === 'lcp' && Math.max(Math.abs(live), Math.abs(base)) >= 1000) {
        return `${sign}${trimZero((abs / 1000).toFixed(1))} s`;
    }
    return `${sign}${Math.round(abs)} ms`;
};

export const getBaselineValue = (metric: Metric, view: ViewBaseline): number | undefined => {
    switch (metric) {
        case 'lcp':
            return view.lcp_p75_ms;
        case 'inp':
            return view.inp_p75_ms;
        case 'cls':
            return view.cls_p75;
        default:
            return undefined;
    }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseBaseline = (raw: unknown): Baseline => {
    if (!isRecord(raw) || !isRecord(raw.views)) {
        throw new Error('Baseline must be an object with a "views" object.');
    }
    return raw as Baseline;
};

export const getViewBaseline = (
    baseline: Baseline,
    viewName: string,
    minSessions: number = DEFAULT_MIN_SESSIONS,
): ViewBaseline | undefined => {
    const view = baseline.views[viewName];
    if (!view || (view.sessions ?? 0) < minSessions) {
        return undefined;
    }
    return view;
};

export const toLiveView = (event: RumViewEventLike): LiveView => {
    const { view } = event;
    const perf = view.performance;
    const toMs = (ns?: number) => (ns === undefined ? undefined : ns / NS_PER_MS);
    return {
        id: view.id,
        name: view.name || (view.url ? new URL(view.url).pathname : ''),
        loadingType: view.loading_type,
        lcpMs: toMs(view.largest_contentful_paint),
        inpMs: toMs(view.interaction_to_next_paint),
        cls: view.cumulative_layout_shift,
        loadingTimeMs: toMs(view.loading_time),
        ttfbMs: toMs(view.first_byte),
        fcpMs: toMs(view.first_contentful_paint),
        lcpTarget: perf?.lcp?.target_selector,
        lcpResource: perf?.lcp?.resource_url,
        inpTarget: perf?.inp?.target_selector,
        clsTarget: perf?.cls?.target_selector,
        errorCount: view.error?.count ?? 0,
    };
};

export const getAppOrigin = (site: string): string => {
    if (site === 'datad0g.com') {
        return 'https://dd.datad0g.com';
    }
    // Regional sites (us3.datadoghq.com, ap1.datadoghq.com) are already app hosts.
    if (/^[a-z]{2}\d\./.test(site)) {
        return `https://${site}`;
    }
    return `https://app.${site}`;
};

export const getSessionsUrl = (site: string, query: string): string =>
    `${getAppOrigin(site)}/rum/sessions?query=${encodeURIComponent(query)}`;

export const getPreviewQuery = (version: string, sessionId?: string): string =>
    ['env:preview', `version:${version}`, sessionId ? `@session.id:${sessionId}` : '']
        .filter(Boolean)
        .join(' ');

export const shortSha = (version: string): string =>
    /^[0-9a-f]{8,}$/i.test(version) ? version.slice(0, 7) : version;

export const formatWindow = (window?: string): string => {
    const match = window?.match(/^(\d+)([dh])$/);
    if (!match) {
        return window ?? '';
    }
    const [, count, unit] = match;
    const label = unit === 'd' ? 'day' : 'hour';
    return `last ${count} ${label}${count === '1' ? '' : 's'}`;
};

export const formatAge = (from: string | undefined, now: number, verb: string): string => {
    const time = from ? Date.parse(from) : NaN;
    if (Number.isNaN(time)) {
        return '';
    }
    const minutes = Math.max(0, Math.round((now - time) / 60000));
    if (minutes < 60) {
        return `${verb} ${minutes} min ago`;
    }
    const hours = Math.round(minutes / 60);
    if (hours < 48) {
        return `${verb} ${hours} h ago`;
    }
    return `${verb} ${Math.round(hours / 24)} d ago`;
};

export const getFileName = (url?: string): string | undefined => {
    if (!url) {
        return undefined;
    }
    try {
        return new URL(url).pathname.split('/').pop() || undefined;
    } catch {
        return undefined;
    }
};

export const escapeHtml = (value: string): string =>
    value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// Keeps the last two steps of a long CSS selector path.
export const shortSelector = (selector: string): string => {
    const parts = selector.split('>');
    return parts.length > 2 ? `…>${parts.slice(-2).join('>')}` : selector;
};

const toSelector = (target: unknown[]): string =>
    target.map((part) => (Array.isArray(part) ? part.join(' ') : String(part))).join(' ');

// A rule is new only when production's failing audits are known and don't include it.
export const diffAudits = (
    violations: AxeViolation[],
    failingInProd: string[] | undefined,
): AuditFinding[] =>
    violations
        .map((violation) => ({
            id: violation.id,
            help: violation.help ?? '',
            selectors: violation.nodes.map((node) => toSelector(node.target)),
            isNew: !!failingInProd && !failingInProd.includes(violation.id),
        }))
        .sort((a, b) => Number(b.isNew) - Number(a.isNew));

// LCP that will never arrive: the SDK skips it on in-app navigations.
export const isLcpUnavailable = (view: LiveView | undefined): boolean =>
    !!view && view.lcpMs === undefined && view.loadingType === 'route_change';

export const formatDuration = (ms: number): string =>
    ms >= 1000 ? `${trimZero((ms / 1000).toFixed(1))} s` : `${Math.round(ms)} ms`;

export const formatDurationDelta = (live: number, base: number): string => {
    const diff = live - base;
    const sign = diff < 0 ? '-' : '+';
    return `${sign}${formatDuration(Math.abs(diff))}`;
};

export const formatBytes = (bytes: number): string => {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        const kb = bytes / 1024;
        return `${kb < 100 ? trimZero(kb.toFixed(1)) : Math.round(kb)} KB`;
    }
    return `${trimZero((bytes / (1024 * 1024)).toFixed(2))} MB`;
};

export const toLiveResource = (event: RumResourceEventLike): LiveResource => {
    const { resource } = event;
    const decoded = resource.decoded_body_size ?? resource.size;
    // Resource Timing reports 0 for sizes it hides from cross-origin pages.
    const sizesKnown = !!decoded || !!resource.encoded_body_size || !!resource.transfer_size;
    return {
        url: resource.url ?? '',
        type: resource.type ?? 'other',
        durationMs: resource.duration === undefined ? undefined : resource.duration / NS_PER_MS,
        decodedBytes: sizesKnown ? decoded : undefined,
        transferBytes: sizesKnown ? resource.transfer_size : undefined,
        cached:
            resource.delivery_type === 'cache' ||
            (sizesKnown && resource.transfer_size === 0 && !!decoded),
    };
};

export type ResourceSummary = {
    count: number;
    decodedBytes: number;
    transferBytes: number;
    cached: number;
    // Files whose sizes the browser hid.
    unsized: number;
};

export const summarizeResources = (resources: LiveResource[], type: string): ResourceSummary =>
    resources
        .filter((resource) => resource.type === type)
        .reduce<ResourceSummary>(
            (summary, resource) => ({
                count: summary.count + 1,
                decodedBytes: summary.decodedBytes + (resource.decodedBytes ?? 0),
                transferBytes: summary.transferBytes + (resource.transferBytes ?? 0),
                cached: summary.cached + (resource.cached ? 1 : 0),
                unsized: summary.unsized + (resource.decodedBytes === undefined ? 1 : 0),
            }),
            { count: 0, decodedBytes: 0, transferBytes: 0, cached: 0, unsized: 0 },
        );

// Biggest scripts first; by duration when the browser hides sizes.
export const getHeaviestScripts = (resources: LiveResource[], count = 5): LiveResource[] =>
    resources
        .filter((resource) => resource.type === 'js')
        .sort(
            (a, b) =>
                (b.decodedBytes ?? -1) - (a.decodedBytes ?? -1) ||
                (b.durationMs ?? 0) - (a.durationMs ?? 0),
        )
        .slice(0, count);

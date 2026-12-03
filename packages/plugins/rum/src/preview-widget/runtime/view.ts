// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { Metric } from './format';
import {
    escapeHtml as esc,
    formatAge,
    formatBytes,
    formatDuration,
    formatDurationDelta,
    getHeaviestScripts,
    summarizeResources,
    formatDelta,
    formatMetric,
    formatWindow,
    getBaselineValue,
    getFileName,
    getPreviewQuery,
    getSessionsUrl,
    getSeverity,
    getViewBaseline,
    isLcpUnavailable,
    shortSelector,
    shortSha,
} from './format';
import { alertIcon, externalIcon, gripIcon, minusIcon, rumIcon, spinnerIcon } from './icons';
import type { AuditFinding, Baseline, LiveResource, LiveView, ViewBaseline } from './types';

export type Tab = 'perf' | 'run' | 'a11y' | 'session';

export type State = {
    open: boolean;
    tab: Tab;
    snap: boolean;
    sdk: 'starting' | 'ready' | 'missing';
    // Set when an SDK was found that can't feed the widget.
    sdkUnsupported?: string;
    baseline: { status: 'loading' | 'ready' | 'failed'; data?: Baseline; error?: string };
    view?: LiveView;
    errorsByView: Record<string, number>;
    resourcesByView: Record<string, LiveResource[]>;
    sessionId?: string;
    replayLink?: string;
    audit: {
        status: 'idle' | 'loading' | 'running' | 'done' | 'failed';
        elementCount?: number;
        findings?: AuditFinding[];
        error?: string;
        hot?: number;
    };
};

export type RenderContext = {
    devServer?: boolean;
    version: string;
    site: string;
    minSessions: number;
    now: number;
    pageViewName: string;
};

const code = (text: string) => `<code>${esc(text)}</code>`;
const sk = (width: number) => `<span class="sk" style="width:${width}px"></span>`;

const metricRow = (name: string, value: string, sub: string, end = '') =>
    `<div class="row"><div><div class="ttl">${name}</div><div class="sub">${sub}</div></div><div class="val"><span class="num">${value}</span>${end}</div></div>`;

const viewName = (state: State, ctx: RenderContext) => state.view?.name || ctx.pageViewName;

const getCurrentViewBaseline = (state: State, ctx: RenderContext): ViewBaseline | undefined =>
    state.baseline.data
        ? getViewBaseline(state.baseline.data, viewName(state, ctx), ctx.minSessions)
        : undefined;

const getNewFailingCount = (state: State) =>
    state.audit.findings?.filter((finding) => finding.isNew).length ?? 0;

export const renderLauncher = (state: State, ctx: RenderContext): string => {
    let content: string;
    if (state.sdk === 'starting') {
        content = `<span class="ico" style="width:36px;height:36px">${spinnerIcon(20)}</span><span class="faint">Starting…</span>`;
    } else if (state.sdk === 'missing') {
        content = `<span class="ico" style="width:36px;height:36px">${rumIcon(22)}</span><span class="pill bad">RUM SDK not found</span>`;
    } else {
        const lcp = state.view?.lcpMs;
        const base = getCurrentViewBaseline(state, ctx)?.lcp_p75_ms;
        content = `<span class="ico" style="width:36px;height:36px">${rumIcon(22)}</span>`;
        if (isLcpUnavailable(state.view)) {
            content += '<span class="faint">LCP on full loads only</span>';
        } else if (lcp === undefined) {
            content += '<span class="faint">Measuring…</span>';
        } else {
            content += `<span>LCP ${formatMetric('lcp', lcp)}</span>`;
            if (base !== undefined) {
                content += `<span class="pill ${getSeverity(lcp, base)}">${formatDelta('lcp', lcp, base)}</span>`;
            }
        }
    }
    const newFailing = getNewFailingCount(state);
    if (state.audit.status === 'done' && newFailing > 0) {
        content += `<span class="pill bad">${newFailing} a11y</span>`;
    }
    return `<div class="lp drag" data-handle="launcher" data-k="launcher" role="button" tabindex="0" title="Drag to move, click to open" aria-label="Open RUM preview. Drag the handle to move."><span class="grip">${gripIcon(18)}</span>${content}</div>`;
};

const header = (state: State, ctx: RenderContext) =>
    `<div class="hd drag" data-handle="header" data-k="header" tabindex="0" aria-label="Drag to move the widget">` +
    `<span class="ico" style="width:30px;height:30px">${state.sdk === 'starting' ? spinnerIcon(16) : rumIcon(18)}</span>` +
    `<div style="flex:1;min-width:0"><div class="ttl">RUM preview</div><div class="sub" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${code(viewName(state, ctx) || '—')} · ${code(shortSha(ctx.version))}</div></div>` +
    `<span style="color:var(--fg-2);display:flex">${gripIcon(18)}</span>` +
    `<button class="btn icon" data-action="collapse" data-k="collapse" aria-label="Collapse">${minusIcon(16)}</button></div>`;

const TABS: Array<[Tab, string]> = [
    ['perf', 'Performance'],
    ['run', 'Run'],
    ['a11y', 'Accessibility'],
    ['session', 'Session'],
];

const tabs = (active: Tab) =>
    `<div class="tabs" role="tablist">${TABS.map(
        ([id, label]) =>
            `<button class="tb${active === id ? ' on' : ''}" role="tab" aria-selected="${active === id}" data-action="tab" data-tab="${id}" data-k="tab-${id}">${label}</button>`,
    ).join('')}</div>`;

const sdkMissing = (state: State) =>
    `<div class="err-blk"><span style="color:var(--bad-fg);display:flex;margin-top:1px">${alertIcon(18)}</span><div><div class="ttl">Couldn’t find the RUM SDK</div>` +
    `<div class="sub" style="margin:2px 0 10px">${esc(state.sdkUnsupported ?? 'An ad blocker may have stopped it, or the build plugin didn’t run for this preview.')}</div>` +
    `<button class="btn" data-action="retry-sdk" data-k="retry-sdk">Retry</button></div></div>`;

const METRICS: Array<[Metric, string, keyof LiveView]> = [
    ['lcp', 'LCP', 'lcpMs'],
    ['inp', 'INP', 'inpMs'],
    ['cls', 'CLS', 'cls'],
];

const target = (selector: string) =>
    `<code title="${esc(selector)}">${esc(shortSelector(selector))}</code>`;

const attribution = (view: LiveView) => {
    const lines: string[] = [];
    if (view.lcpTarget) {
        const file = getFileName(view.lcpResource);
        lines.push(`LCP element ${target(view.lcpTarget)}${file ? ` · ${esc(file)}` : ''}`);
    }
    if (view.inpTarget) {
        lines.push(
            `INP target ${target(view.inpTarget)}${view.inpMs !== undefined ? ` · ${formatMetric('inp', view.inpMs)}` : ''}`,
        );
    }
    if (view.clsTarget) {
        lines.push(`Layout shift ${target(view.clsTarget)}`);
    }
    return lines.length ? `<div class="sub attr">${lines.join('<br>')}</div>` : '';
};

const perfBody = (state: State, ctx: RenderContext): string => {
    if (state.sdk === 'missing') {
        return `${sdkMissing(state)}<div class="note">The accessibility audit still works without the SDK.</div>`;
    }
    if (state.sdk === 'starting') {
        return `${METRICS.map(([, label]) =>
            metricRow(label, sk(48), 'Waiting for the RUM SDK'),
        ).join('')}<div class="note">Starting… The RUM SDK hasn’t reported this view yet.</div>`;
    }

    const view = state.view;
    const baselineFailed = state.baseline.status === 'failed';
    const viewBaseline = getCurrentViewBaseline(state, ctx);
    const lcpUnavailable = isLcpUnavailable(view);
    const measuring = view?.lcpMs === undefined && !lcpUnavailable;
    let html = '';

    for (const [metric, label, key] of METRICS) {
        const live = view?.[key] as number | undefined;
        const base = viewBaseline ? getBaselineValue(metric, viewBaseline) : undefined;
        const sub = base !== undefined ? `prod p75 ${formatMetric(metric, base)}` : 'No baseline';
        if (metric === 'inp' && live === undefined) {
            html += metricRow(
                label,
                '<span class="sub" style="font-size:13px">Waiting</span>',
                'Interact with the page to measure',
            );
            continue;
        }
        if (metric === 'lcp' && lcpUnavailable) {
            html += metricRow(
                label,
                '<span class="sub" style="font-size:13px">Not measured</span>',
                'Measured on full page loads. Reload to measure.',
            );
            continue;
        }
        if (live === undefined) {
            html += metricRow(label, sk(48), sub, base !== undefined ? sk(40) : '');
            continue;
        }
        let end = '';
        if (metric === 'cls' && measuring) {
            end = '<span class="pill mut">Updating</span>';
        } else if (base !== undefined) {
            end = `<span class="pill ${getSeverity(live, base)}">${formatDelta(metric, live, base)}</span>`;
        }
        html += metricRow(label, formatMetric(metric, live), sub, end);
    }

    if (measuring) {
        html +=
            '<div class="note">LCP is still being measured. Values settle once the page is interactive.</div>';
    } else if (view) {
        html += attribution(view);
    }

    if (baselineFailed) {
        html +=
            '<div class="note err">Couldn’t load the production baseline. Live values still apply. <button class="btn link inline" data-action="retry-baseline" data-k="retry-baseline">Retry</button></div>';
    } else if (state.baseline.status === 'loading') {
        html += '<div class="sub faint" style="margin-top:10px">Loading production baseline…</div>';
    } else if (!viewBaseline) {
        html +=
            '<div class="note">Not enough production sessions for this view to compute a baseline. Live values above still apply.</div>';
    } else {
        const data = state.baseline.data!;
        const meta = [formatWindow(data.window), formatAge(data.generatedAt, ctx.now, 'built')]
            .filter(Boolean)
            .join(' · ');
        html += `<div class="sub faint" style="margin-top:10px">Baseline: prod p75${meta ? `, ${esc(meta)}` : ''}</div>`;
    }
    return html;
};

const a11yBody = (state: State, ctx: RenderContext): string => {
    const { audit } = state;
    if (audit.status === 'loading' || audit.status === 'running') {
        const detail =
            audit.status === 'loading'
                ? 'Loading axe-core…'
                : `Checking ${(audit.elementCount ?? 0).toLocaleString('en-US')} elements`;
        return (
            `<div style="padding-top:6px;display:flex;align-items:center;gap:8px" class="ttl">${spinnerIcon(16)}Checking the page…</div>` +
            `<div class="pbar"><i></i></div><div class="sub">${detail}</div>` +
            `<div style="margin-top:10px"><button class="btn link" data-action="cancel-audit" data-k="cancel-audit">Cancel</button></div>`
        );
    }
    if (audit.status === 'idle' || audit.status === 'failed') {
        const failure =
            audit.status === 'failed'
                ? `<div class="note err" style="margin:0 0 10px">The audit didn’t finish: ${esc(audit.error ?? 'unknown error')}</div>`
                : '';
        return (
            `<div style="padding-top:6px" class="ttl">Audit not run yet</div>` +
            `<div class="sub" style="margin:2px 0 10px">Audits run on demand so they don’t slow the page down.</div>${failure}` +
            `<button class="btn" data-action="run-audit" data-k="run-audit">Run audit</button>`
        );
    }

    const findings = audit.findings ?? [];
    // Lighthouse runs come from synthetic tests, so they don't depend on real-user session counts.
    const lighthouse = state.baseline.data?.views[viewName(state, ctx)]?.lighthouse;
    const canDiff = !!lighthouse?.failingAudits;
    const newCount = getNewFailingCount(state);
    const title = canDiff
        ? `${newCount === 0 ? 'No' : newCount} new failing audit${newCount === 1 ? '' : 's'} vs production`
        : `${findings.length} failing audit${findings.length === 1 ? '' : 's'}`;
    const audited = formatAge(lighthouse?.auditedAt, ctx.now, 'audited');
    const score =
        lighthouse?.a11y !== undefined
            ? `Lighthouse accessibility in prod: ${Math.round(lighthouse.a11y)}${audited ? ` · ${audited}` : ''}`
            : '';
    const context = !lighthouse
        ? 'No Lighthouse baseline for this view'
        : canDiff
          ? score || 'Lighthouse failing audits in prod'
          : `${score || 'Lighthouse audit in prod'}. Its audit list isn’t available, so nothing is compared.`;
    let html = `<div style="padding-top:6px" class="ttl">${title}</div><div class="sub" style="margin-bottom:6px">${context}</div>`;
    findings.forEach((finding, index) => {
        const count = finding.selectors.length;
        const pill = canDiff
            ? `<span class="pill ${finding.isNew ? 'bad' : 'mut'}">${finding.isNew ? 'New' : 'Also in prod'}</span>`
            : '';
        html +=
            `<div class="row audit" data-audit="${index}"${audit.hot === index ? ' data-hot' : ''} title="${esc(finding.help)}">` +
            `<div><div class="mono" style="font-size:12px">${esc(finding.id)}</div><div class="sub">${count} element${count === 1 ? '' : 's'}</div></div>` +
            `<div class="val">${pill}<button class="btn sm" data-action="highlight" data-index="${index}" data-k="highlight-${index}" aria-label="Highlight ${esc(finding.id)} elements">Highlight</button></div></div>`;
    });
    if (!findings.length) {
        html += '<div class="note">axe-core found no failing audits on this page.</div>';
    }
    html +=
        '<div class="sub faint" style="margin-top:8px">Automated checks cover only part of WCAG, and this audit reads the live page.</div>' +
        '<div style="margin-top:8px"><button class="btn sm" data-action="run-audit" data-k="run-audit">Run again</button></div>';
    return html;
};

const sessionBody = (state: State, ctx: RenderContext): string => {
    if (state.sdk === 'missing') {
        return `${sdkMissing(state)}`;
    }
    const snap = `<label class="opt"><input type="checkbox" data-action="snap" data-k="snap"${state.snap ? ' checked' : ''}> Snap to corners</label>`;
    if (!state.sessionId) {
        return (
            `<div class="cards"><div class="card"><div class="sub">JS errors</div><div style="margin-top:6px">${sk(24)}</div></div>` +
            `<div class="card"><div class="sub">Views in this session</div><div style="margin-top:6px">${sk(24)}</div></div></div>` +
            `<div class="note">Waiting for the RUM session to start. Links appear once it has an id.</div>${snap}`
        );
    }
    const errors = Object.values(state.errorsByView).reduce((sum, count) => sum + count, 0);
    const views = Object.keys(state.errorsByView).length;
    const link = (label: string, href: string, key: string) =>
        `<a class="tbtn" href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-k="${key}">${label} ${externalIcon(15)}</a>`;
    return (
        `<div class="cards"><div class="card"><div class="sub">JS errors</div><div class="n">${errors}</div></div>` +
        `<div class="card"><div class="sub">Views in this session</div><div class="n">${views}</div></div></div>` +
        `<div class="links">${link('Open this session in Datadog', getSessionsUrl(ctx.site, getPreviewQuery(ctx.version, state.sessionId)), 'link-session')}${
            state.replayLink ? link('View session replay', state.replayLink, 'link-replay') : ''
        }${link('All sessions for this version', getSessionsUrl(ctx.site, getPreviewQuery(ctx.version)), 'link-version')}</div>${snap}`
    );
};

const PAGE_LOAD: Array<[string, 'loadingTimeMs' | 'ttfbMs' | 'fcpMs', keyof ViewBaseline]> = [
    ['Loading time', 'loadingTimeMs', 'loading_time_p75_ms'],
    ['Time to first byte', 'ttfbMs', 'ttfb_p75_ms'],
    ['First contentful paint', 'fcpMs', 'fcp_p75_ms'],
];

const resourceRow = (label: string, resources: LiveResource[], type: string) => {
    const summary = summarizeResources(resources, type);
    if (!summary.count) {
        return metricRow(label, '0', 'No files on this view yet');
    }
    const sized = summary.count - summary.unsized;
    const value = sized ? formatBytes(summary.decodedBytes) : '—';
    const parts = [`${summary.count} file${summary.count === 1 ? '' : 's'}`];
    if (sized) {
        parts.push(`${formatBytes(summary.transferBytes)} transferred`);
    }
    if (summary.cached) {
        parts.push(`${summary.cached} cached`);
    }
    if (summary.unsized) {
        parts.push(`${summary.unsized} without size`);
    }
    return metricRow(label, value, parts.join(' · '));
};

const fileName = (url: string) => {
    try {
        const { pathname } = new URL(url);
        return pathname.split('/').filter(Boolean).pop() || pathname;
    } catch {
        return url;
    }
};

const runBody = (state: State, ctx: RenderContext): string => {
    if (state.sdk === 'missing') {
        return sdkMissing(state);
    }
    const view = state.view;
    if (state.sdk === 'starting' || !view) {
        return `${PAGE_LOAD.map(([label]) =>
            metricRow(label, sk(48), 'Waiting for the RUM SDK'),
        ).join('')}<div class="note">Starting… The RUM SDK hasn’t reported this view yet.</div>`;
    }

    const fullLoad = view.loadingType !== 'route_change';
    const viewBaseline = getCurrentViewBaseline(state, ctx);
    let html = '<div class="ttl" style="padding-top:6px">Page load</div>';
    for (const [label, key, baseKey] of PAGE_LOAD) {
        const live = view[key];
        const base = fullLoad ? (viewBaseline?.[baseKey] as number | undefined) : undefined;
        if (!fullLoad && key !== 'loadingTimeMs') {
            html += metricRow(label, '—', 'Measured on full page loads');
            continue;
        }
        const sub =
            base !== undefined
                ? `prod p75 ${formatDuration(base)}`
                : fullLoad
                  ? 'No baseline'
                  : 'In-app navigation; baseline covers full page loads';
        if (live === undefined) {
            html += metricRow(label, sk(48), sub);
            continue;
        }
        const end =
            base !== undefined
                ? `<span class="pill ${getSeverity(live, base)}">${formatDurationDelta(live, base)}</span>`
                : '';
        html += metricRow(label, formatDuration(live), sub, end);
    }

    const resources = state.resourcesByView[view.id] ?? [];
    html += '<div class="ttl" style="padding-top:10px">Scripts and styles</div>';
    html += resourceRow('JavaScript', resources, 'js') + resourceRow('CSS', resources, 'css');

    const heaviest = getHeaviestScripts(resources);
    if (heaviest.length) {
        html += `<div class="sub attr">${heaviest
            .map(
                (resource) =>
                    `<span title="${esc(resource.url)}">${code(fileName(resource.url))}</span> · ${
                        resource.decodedBytes !== undefined
                            ? formatBytes(resource.decodedBytes)
                            : 'size hidden'
                    }${resource.durationMs !== undefined ? ` · ${formatDuration(resource.durationMs)}` : ''}${
                        resource.cached ? ' · cached' : ''
                    }`,
            )
            .join('<br>')}</div>`;
    }
    if (resources.some((resource) => resource.decodedBytes === undefined)) {
        html +=
            '<div class="note">Some sizes are hidden: the browser only reports them for cross-origin files sent with a Timing-Allow-Origin header.</div>';
    }
    if (ctx.devServer) {
        html +=
            '<div class="note">Dev server: modules are served unbundled, so file counts and sizes don’t match a production build.</div>';
    }
    return html;
};

export const renderPanel = (state: State, ctx: RenderContext): string => {
    const body =
        state.tab === 'perf'
            ? perfBody(state, ctx)
            : state.tab === 'run'
              ? runBody(state, ctx)
              : state.tab === 'a11y'
                ? a11yBody(state, ctx)
                : sessionBody(state, ctx);
    return `<div class="pn" role="dialog" aria-label="RUM preview">${header(state, ctx)}${tabs(state.tab)}<div class="body" role="tabpanel">${body}</div></div>`;
};

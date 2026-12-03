// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    DEFAULT_MIN_SESSIONS,
    diffAudits,
    parseBaseline,
    toLiveResource,
    toLiveView,
} from './format';
import type { Corner, Point, Size } from './position';
import {
    CLICK_THRESHOLD,
    KEY_STEP,
    anchorResize,
    clamp,
    cornerPosition,
    nearestCorner,
} from './position';
import { STYLES } from './styles';
import type { PreviewWidgetRuntimeConfig, RumResourceEventLike, RumViewEventLike } from './types';
import type { RenderContext, State, Tab } from './view';
import { renderLauncher, renderPanel } from './view';

export const HOST_ID = 'dd-rum-preview-widget';
const STORAGE_KEY = 'dd-rum-preview-widget:v1';
const SDK_POLL_MS = 200;
// Bounds memory on pages that load many modules, like unbundled dev servers.
const MAX_RESOURCES_PER_VIEW = 2000;
const MAX_TRACKED_VIEWS = 5;
const RESOURCE_RENDER_DELAY_MS = 250;
const DEFAULT_SDK_TIMEOUT_MS = 15000;

type RumGlobal = {
    addPlugin?: (plugin: {
        name: string;
        onInit?: (options: {
            registerEventCollectedHook?: (
                callback: (params: { eventType: string; event?: unknown }) => void,
            ) => unknown;
        }) => void;
    }) => void;
    getInternalContext?: () => { session_id?: string } | undefined;
    getSessionReplayLink?: () => string | undefined;
    // Present on the async loader stub until the SDK replaces it.
    onReady?: (callback: () => void) => void;
};

type Persisted = { x?: number; y?: number; open?: boolean; tab?: Tab; snap?: boolean };

const readPersisted = (): Persisted => {
    try {
        return JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}') as Persisted;
    } catch {
        return {};
    }
};

const writePersisted = (value: Persisted) => {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {
        // Storage can be unavailable; the widget works without it.
    }
};

const queryTarget = (selector: string): Element | null => {
    try {
        return document.querySelector(selector);
    } catch {
        return null;
    }
};

class PreviewWidget {
    private readonly config: PreviewWidgetRuntimeConfig;
    private readonly state: State;
    private readonly host: HTMLElement;
    private readonly shadow: ShadowRoot;
    private readonly dock: HTMLDivElement;
    private readonly zones: HTMLDivElement[] = [];
    private readonly overlay: HTMLDivElement;
    private readonly live: HTMLDivElement;
    private pos: Point | undefined;
    private drag:
        | {
              dx: number;
              dy: number;
              x0: number;
              y0: number;
              handle: string;
              grip: boolean;
              moved: boolean;
              pointerId: number;
          }
        | undefined;
    private rum: RumGlobal | undefined;
    private sdkTimer: ReturnType<typeof setTimeout> | undefined;
    private auditRun = 0;
    private pendingRender = false;
    private renderTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(config: PreviewWidgetRuntimeConfig) {
        this.config = config;
        const persisted = readPersisted();
        this.state = {
            open: persisted.open ?? false,
            tab: persisted.tab ?? 'perf',
            snap: persisted.snap ?? true,
            sdk: 'starting',
            baseline: { status: 'loading' },
            errorsByView: {},
            resourcesByView: {},
            audit: { status: 'idle' },
        };
        if (persisted.x !== undefined && persisted.y !== undefined) {
            this.pos = { x: persisted.x, y: persisted.y };
        }

        this.host = document.createElement('div');
        this.host.id = HOST_ID;
        // Keep the widget out of session replays.
        this.host.setAttribute('data-dd-privacy', 'hidden');
        this.host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647';
        this.shadow = this.host.attachShadow({ mode: 'open' });

        const style = document.createElement('style');
        style.textContent = STYLES;
        const root = document.createElement('div');
        root.className = 'root';
        this.overlay = document.createElement('div');
        this.overlay.className = 'overlay';
        for (let i = 0; i < 4; i++) {
            const zone = document.createElement('div');
            zone.className = 'zone';
            this.zones.push(zone);
            root.appendChild(zone);
        }
        this.dock = document.createElement('div');
        this.dock.className = 'dock';
        this.live = document.createElement('div');
        this.live.className = 'sr';
        this.live.setAttribute('role', 'status');
        this.live.setAttribute('aria-live', 'polite');
        root.append(this.overlay, this.dock, this.live);
        this.shadow.append(style, root);
    }

    mount() {
        // Inside body, so the host's design tokens and font reach the shadow root.
        document.body.appendChild(this.host);
        this.bindEvents();
        this.render();
        this.connectSdk();
        this.loadBaseline();
    }

    private get ctx(): RenderContext {
        return {
            devServer: this.config.devServer,
            version: this.config.version,
            site: this.config.site,
            minSessions: this.config.minSessions ?? DEFAULT_MIN_SESSIONS,
            now: Date.now(),
            pageViewName: window.location.pathname,
        };
    }

    private announce(message: string) {
        this.live.textContent = message;
    }

    private persist() {
        writePersisted({
            x: this.pos?.x,
            y: this.pos?.y,
            open: this.state.open,
            tab: this.state.tab,
            snap: this.state.snap,
        });
    }

    // SDK

    private connectSdk() {
        clearTimeout(this.sdkTimer);
        this.state.sdk = 'starting';
        this.state.sdkUnsupported = undefined;
        const startedAt = Date.now();
        const timeout = this.config.sdkTimeoutMs ?? DEFAULT_SDK_TIMEOUT_MS;
        const getRum = () => (window as unknown as { DD_RUM?: RumGlobal }).DD_RUM;
        let waitingOnStub = false;
        const poll = () => {
            const rum = getRum();
            if (rum?.addPlugin) {
                this.attachToSdk(rum);
                return;
            }
            if (rum?.onReady && !waitingOnStub) {
                waitingOnStub = true;
                rum.onReady(() => {
                    const ready = getRum();
                    if (ready?.addPlugin && this.state.sdk !== 'ready') {
                        clearTimeout(this.sdkTimer);
                        this.attachToSdk(ready);
                    }
                });
            }
            if (Date.now() - startedAt >= timeout) {
                this.state.sdk = 'missing';
                if (rum && !rum.onReady) {
                    this.state.sdkUnsupported =
                        'This RUM SDK version can’t share view data with plugins. It needs addPlugin() and the event in registerEventCollectedHook.';
                }
                this.announce('Couldn’t find the RUM SDK.');
                this.render();
                return;
            }
            this.sdkTimer = setTimeout(poll, SDK_POLL_MS);
        };
        poll();
    }

    private attachToSdk(rum: RumGlobal) {
        this.rum = rum;
        let hasHook = false;
        rum.addPlugin!({
            name: 'rum-preview-widget',
            onInit: ({ registerEventCollectedHook }) => {
                if (!registerEventCollectedHook) {
                    return;
                }
                hasHook = true;
                registerEventCollectedHook(({ eventType, event }) => {
                    if (eventType !== 'view' && eventType !== 'resource') {
                        return;
                    }
                    if (!event) {
                        this.markUnsupported();
                        return;
                    }
                    if (eventType === 'view') {
                        this.onViewEvent(event as RumViewEventLike);
                    } else {
                        this.onResourceEvent(event as RumResourceEventLike);
                    }
                });
            },
        });
        this.state.sdk = 'ready';
        this.state.sessionId = rum.getInternalContext?.()?.session_id;
        this.announce('RUM SDK connected. Measuring this view.');
        this.render();
        // onInit can run asynchronously; give it the same window as the SDK lookup.
        setTimeout(() => {
            if (!hasHook && this.state.sdk === 'ready' && !this.state.view) {
                this.markUnsupported();
            }
        }, this.config.sdkTimeoutMs ?? DEFAULT_SDK_TIMEOUT_MS);
    }

    private markUnsupported() {
        if (this.state.sdk === 'missing') {
            return;
        }
        this.state.sdk = 'missing';
        this.state.sdkUnsupported =
            'This RUM SDK version can’t share view data with plugins. It needs addPlugin() and the event in registerEventCollectedHook.';
        this.announce('The RUM SDK can’t share view data with the widget.');
        this.render();
    }

    private onResourceEvent(event: RumResourceEventLike) {
        const viewId = event.view?.id;
        if (!viewId) {
            return;
        }
        const byView = this.state.resourcesByView;
        if (!byView[viewId]) {
            const tracked = Object.keys(byView);
            if (tracked.length >= MAX_TRACKED_VIEWS) {
                delete byView[tracked[0]];
            }
            byView[viewId] = [];
        }
        if (byView[viewId].length < MAX_RESOURCES_PER_VIEW) {
            byView[viewId].push(toLiveResource(event));
        }
        if (viewId === this.state.view?.id && this.state.open && this.state.tab === 'run') {
            this.scheduleRender();
        }
    }

    private scheduleRender() {
        if (this.renderTimer !== undefined) {
            return;
        }
        this.renderTimer = setTimeout(() => {
            this.renderTimer = undefined;
            this.render();
        }, RESOURCE_RENDER_DELAY_MS);
    }

    private onViewEvent(event: RumViewEventLike) {
        const view = toLiveView(event);
        const viewChanged = this.state.view?.id !== view.id;
        this.state.view = view;
        this.state.errorsByView[view.id] = view.errorCount;
        this.state.sessionId = event.session?.id ?? this.state.sessionId;
        this.state.replayLink = this.rum?.getSessionReplayLink?.() ?? this.state.replayLink;
        if (viewChanged) {
            this.clearHighlight();
            this.state.audit = { status: 'idle' };
        }
        this.render();
    }

    // Baseline

    private async loadBaseline() {
        this.state.baseline = { status: 'loading' };
        this.render();
        try {
            const data = parseBaseline(await this.config.loadBaseline());
            this.state.baseline = { status: 'ready', data };
        } catch (error) {
            this.state.baseline = {
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
            };
            this.announce('Couldn’t load the production baseline.');
        }
        this.render();
    }

    // Accessibility audit

    private async runAudit() {
        const run = ++this.auditRun;
        this.clearHighlight();
        this.state.audit = { status: 'loading' };
        this.announce('Loading axe-core.');
        this.render();
        try {
            const axe = await this.config.loadAxe();
            if (run !== this.auditRun) {
                return;
            }
            this.state.audit = {
                status: 'running',
                elementCount: document.getElementsByTagName('*').length,
            };
            this.render();
            const result = await axe.run(document, {
                exclude: [[`#${HOST_ID}`]],
                resultTypes: ['violations'],
            });
            if (run !== this.auditRun) {
                return;
            }
            const failingInProd =
                this.state.baseline.data?.views[this.state.view?.name || this.ctx.pageViewName]
                    ?.lighthouse?.failingAudits;
            const findings = diffAudits(result.violations, failingInProd);
            this.state.audit = { status: 'done', findings };
            const newCount = findings.filter((finding) => finding.isNew).length;
            this.announce(
                `Audit done: ${findings.length} failing audits, ${newCount} new vs production.`,
            );
        } catch (error) {
            if (run !== this.auditRun) {
                return;
            }
            this.state.audit = {
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
            };
            this.announce('The accessibility audit failed.');
        }
        this.render();
    }

    private cancelAudit() {
        this.auditRun++;
        this.state.audit = { status: 'idle' };
        this.announce('Audit canceled.');
        this.render();
    }

    private highlight(index: number | undefined, scroll = false) {
        this.overlay.textContent = '';
        this.state.audit.hot = index;
        const finding = index === undefined ? undefined : this.state.audit.findings?.[index];
        this.shadow
            .querySelectorAll('.audit')
            .forEach((row) =>
                row.toggleAttribute('data-hot', row.getAttribute('data-audit') === String(index)),
            );
        if (!finding) {
            return;
        }
        const elements = finding.selectors
            .map(queryTarget)
            .filter((element): element is Element => !!element);
        if (scroll && elements[0]) {
            elements[0].scrollIntoView({ block: 'center' });
        }
        for (const element of elements) {
            const rect = element.getBoundingClientRect();
            const box = document.createElement('div');
            box.className = 'hl';
            box.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px`;
            this.overlay.appendChild(box);
        }
    }

    private clearHighlight() {
        this.overlay.textContent = '';
        this.state.audit.hot = undefined;
    }

    // Layout

    private viewport(): Size {
        return {
            w: document.documentElement.clientWidth,
            h: document.documentElement.clientHeight,
        };
    }

    private size(): Size {
        return { w: this.dock.offsetWidth, h: this.dock.offsetHeight };
    }

    private place(point: Point, animate = false) {
        this.pos = clamp(point, this.size(), this.viewport());
        this.dock.classList.toggle('anim', animate);
        this.dock.style.left = `${this.pos.x}px`;
        this.dock.style.top = `${this.pos.y}px`;
    }

    private showZones(show: boolean) {
        const size = this.size();
        const viewport = this.viewport();
        const hot = show && this.pos ? nearestCorner(this.pos, size, viewport) : -1;
        this.zones.forEach((zone, corner) => {
            const point = cornerPosition(corner as Corner, size, viewport);
            zone.style.display = show ? 'block' : 'none';
            zone.style.left = `${point.x}px`;
            zone.style.top = `${point.y}px`;
            zone.style.width = `${size.w}px`;
            zone.style.height = `${size.h}px`;
            zone.style.borderRadius = this.state.open ? '12px' : '999px';
            zone.classList.toggle('hot', corner === hot);
        });
    }

    private render() {
        if (this.drag?.moved) {
            this.pendingRender = true;
            return;
        }
        const before = this.size();
        const focusKey = this.shadow.activeElement?.getAttribute('data-k');
        this.dock.innerHTML = this.state.open
            ? renderPanel(this.state, this.ctx)
            : renderLauncher(this.state, this.ctx);
        if (this.state.audit.hot !== undefined) {
            this.shadow
                .querySelector(`.audit[data-audit="${this.state.audit.hot}"]`)
                ?.setAttribute('data-hot', '');
        }
        const after = this.size();
        if (!this.pos) {
            this.place(cornerPosition(3, after, this.viewport()));
        } else if (before.w !== after.w || before.h !== after.h) {
            this.place(
                before.w && before.h
                    ? anchorResize(this.pos, before, after, this.viewport())
                    : this.pos,
            );
        }
        if (focusKey) {
            (this.shadow.querySelector(`[data-k="${focusKey}"]`) as HTMLElement | null)?.focus();
        }
    }

    private setOpen(open: boolean) {
        this.state.open = open;
        if (!open) {
            this.clearHighlight();
        }
        this.persist();
        this.render();
        (
            this.shadow.querySelector(open ? '[data-k="header"]' : '[data-k="launcher"]') as
                | HTMLElement
                | undefined
        )?.focus();
    }

    // Events

    private bindEvents() {
        const dock = this.dock;

        dock.addEventListener('pointerdown', (event) => {
            const target = event.target as Element;
            const handle = target.closest('.drag');
            if (!handle || target.closest('button,a,input') || event.button !== 0 || !this.pos) {
                return;
            }
            this.drag = {
                dx: event.clientX - this.pos.x,
                dy: event.clientY - this.pos.y,
                x0: event.clientX,
                y0: event.clientY,
                handle: handle.getAttribute('data-handle') ?? '',
                grip: !!target.closest('.grip'),
                moved: false,
                pointerId: event.pointerId,
            };
            dock.setPointerCapture(event.pointerId);
        });

        dock.addEventListener('pointermove', (event) => {
            const drag = this.drag;
            if (!drag || drag.pointerId !== event.pointerId) {
                return;
            }
            if (
                !drag.moved &&
                Math.abs(event.clientX - drag.x0) + Math.abs(event.clientY - drag.y0) >
                    CLICK_THRESHOLD
            ) {
                drag.moved = true;
                dock.querySelector('.lp')?.classList.add('lift');
            }
            if (!drag.moved) {
                return;
            }
            this.place({ x: event.clientX - drag.dx, y: event.clientY - drag.dy });
            if (this.state.snap) {
                this.showZones(true);
            }
        });

        const endDrag = (event: PointerEvent, canceled: boolean) => {
            const drag = this.drag;
            if (!drag || drag.pointerId !== event.pointerId) {
                return;
            }
            this.drag = undefined;
            if (dock.hasPointerCapture(event.pointerId)) {
                dock.releasePointerCapture(event.pointerId);
            }
            if (drag.moved) {
                if (this.state.snap && this.pos) {
                    const corner = nearestCorner(this.pos, this.size(), this.viewport());
                    this.place(cornerPosition(corner, this.size(), this.viewport()), true);
                }
                this.showZones(false);
                dock.querySelector('.lp')?.classList.remove('lift');
                this.persist();
                if (this.pendingRender) {
                    this.pendingRender = false;
                    this.render();
                }
            } else if (!canceled && drag.handle === 'launcher' && !drag.grip) {
                this.setOpen(true);
            }
        };
        dock.addEventListener('pointerup', (event) => endDrag(event, false));
        dock.addEventListener('pointercancel', (event) => endDrag(event, true));

        dock.addEventListener('keydown', (event) => {
            const target = event.target as Element;
            const handle = target.closest('.drag');
            if (event.key === 'Escape' && this.state.open) {
                event.preventDefault();
                this.setOpen(false);
                return;
            }
            if (!handle || target !== handle || !this.pos) {
                return;
            }
            const step: Record<string, [number, number]> = {
                ArrowLeft: [-KEY_STEP, 0],
                ArrowRight: [KEY_STEP, 0],
                ArrowUp: [0, -KEY_STEP],
                ArrowDown: [0, KEY_STEP],
            };
            const move = step[event.key];
            if (move) {
                event.preventDefault();
                this.place({ x: this.pos.x + move[0], y: this.pos.y + move[1] });
                this.persist();
            } else if (
                (event.key === 'Enter' || event.key === ' ') &&
                handle.getAttribute('data-handle') === 'launcher'
            ) {
                event.preventDefault();
                this.setOpen(true);
            }
        });

        dock.addEventListener('click', (event) => {
            const actionable = (event.target as Element).closest('[data-action]');
            if (!actionable) {
                return;
            }
            switch (actionable.getAttribute('data-action')) {
                case 'collapse':
                    this.setOpen(false);
                    break;
                case 'tab':
                    this.state.tab = actionable.getAttribute('data-tab') as Tab;
                    this.clearHighlight();
                    this.persist();
                    this.render();
                    break;
                case 'run-audit':
                    this.runAudit();
                    break;
                case 'cancel-audit':
                    this.cancelAudit();
                    break;
                case 'retry-sdk':
                    this.connectSdk();
                    this.render();
                    break;
                case 'retry-baseline':
                    this.loadBaseline();
                    break;
                case 'highlight':
                    this.highlight(Number(actionable.getAttribute('data-index')), true);
                    break;
                case 'snap':
                    this.state.snap = (actionable as HTMLInputElement).checked;
                    this.persist();
                    break;
                default:
                    break;
            }
        });

        const hoverAudit = (event: Event) => {
            const row = (event.target as Element).closest('.audit');
            if (row) {
                this.highlight(Number(row.getAttribute('data-audit')));
            }
        };
        const leaveAudit = (event: Event) => {
            const row = (event.target as Element).closest('.audit');
            const next = (event as FocusEvent | MouseEvent).relatedTarget as Element | null;
            if (row && !row.contains(next)) {
                this.highlight(undefined);
            }
        };
        dock.addEventListener('mouseover', hoverAudit);
        dock.addEventListener('mouseout', leaveAudit);
        dock.addEventListener('focusin', hoverAudit);
        dock.addEventListener('focusout', leaveAudit);

        window.addEventListener('resize', () => {
            if (this.pos) {
                this.place(this.pos);
            }
        });
        let scrollFrame = 0;
        window.addEventListener(
            'scroll',
            () => {
                cancelAnimationFrame(scrollFrame);
                scrollFrame = requestAnimationFrame(() => {
                    if (this.state.audit.hot !== undefined) {
                        this.highlight(this.state.audit.hot);
                    }
                });
            },
            { passive: true, capture: true },
        );
    }
}

export const startPreviewWidget = (config: PreviewWidgetRuntimeConfig): void => {
    const globalAny = window as unknown as Record<string, unknown>;
    if (globalAny.DD_RUM_PREVIEW_WIDGET_STARTED) {
        return;
    }
    globalAny.DD_RUM_PREVIEW_WIDGET_STARTED = true;
    const start = () => new PreviewWidget(config).mount();
    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    }
};

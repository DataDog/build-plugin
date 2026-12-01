// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

// Binds to the host's DRUIDS tokens, which inherit into the shadow root; fallbacks cover hosts without them.
const LIGHT_FALLBACKS = `
  --rpw-fb-bg:#ffffff;--rpw-fb-muted:#eef0f4;--rpw-fb-fg:#1c2330;--rpw-fb-fg-2:#566074;
  --rpw-fb-line:#e1e5ec;--rpw-fb-line-strong:#c7cdd9;
  --rpw-fb-accent-bg:#e4ecfc;--rpw-fb-accent-fg:#2a62d9;--rpw-fb-accent-line:#2a62d9;
  --rpw-fb-bad-bg:#fde8e8;--rpw-fb-bad-fg:#a12626;--rpw-fb-good-bg:#e3f4e8;--rpw-fb-good-fg:#1f6b3a;
  --rpw-fb-warn-bg:#fdf0d5;--rpw-fb-warn-fg:#8a5a00;`;

const DARK_FALLBACKS = `
  --rpw-fb-bg:#1a1f28;--rpw-fb-muted:#232a35;--rpw-fb-fg:#e8ebf2;--rpw-fb-fg-2:#a3adc0;
  --rpw-fb-line:#2b3340;--rpw-fb-line-strong:#3a4454;
  --rpw-fb-accent-bg:#1d2b4d;--rpw-fb-accent-fg:#b9ceff;--rpw-fb-accent-line:#7aa2ff;
  --rpw-fb-bad-bg:#3c1e22;--rpw-fb-bad-fg:#ff9a9a;--rpw-fb-good-bg:#1b3326;--rpw-fb-good-fg:#86d9a4;
  --rpw-fb-warn-bg:#3a2e12;--rpw-fb-warn-fg:#f2c46b;`;

export const STYLES = `
:host{all:initial;${LIGHT_FALLBACKS}}
@media (prefers-color-scheme:dark){:host{${DARK_FALLBACKS}}}
.root{
  --bg:var(--ui-background-elevated,var(--rpw-fb-bg));--muted:var(--ui-background-secondary,var(--rpw-fb-muted));
  --fg:var(--ui-text,var(--rpw-fb-fg));--fg-2:var(--ui-text-secondary,var(--rpw-fb-fg-2));
  --line:var(--ui-border,var(--rpw-fb-line));--line-strong:var(--ui-text-disabled,var(--rpw-fb-line-strong));
  --accent-bg:var(--ui-interaction-secondary,var(--rpw-fb-accent-bg));--accent-fg:var(--ui-interaction-primary,var(--rpw-fb-accent-fg));
  --accent-line:var(--ui-interaction-primary,var(--rpw-fb-accent-line));
  --bad-bg:var(--ui-status-danger-soft,var(--rpw-fb-bad-bg));--bad-fg:var(--ui-status-danger-contrast,var(--rpw-fb-bad-fg));
  --good-bg:var(--ui-status-success-soft,var(--rpw-fb-good-bg));--good-fg:var(--ui-status-success-contrast,var(--rpw-fb-good-fg));
  --warn-bg:var(--ui-status-warning-soft,var(--rpw-fb-warn-bg));--warn-fg:var(--ui-status-warning-contrast,var(--rpw-fb-warn-fg));
  --ctl-radius:8px;
  font:400 13px/1.45 NotoSans,system-ui,-apple-system,'Segoe UI',Arial,sans-serif;color:var(--fg);
}
*{box-sizing:border-box}
code,.mono{font-family:ui-monospace,Menlo,monospace;font-size:.86em}
code{background:var(--muted);padding:1px 5px;border-radius:4px}
:focus-visible{outline:2px solid var(--accent-line);outline-offset:2px}
.dock{position:fixed;left:0;top:0;z-index:2147483647;touch-action:none}
.zone{position:fixed;z-index:2147483646;border:1.5px dashed var(--line-strong);display:none;pointer-events:none}
.zone.hot{border-color:var(--accent-line);background:var(--accent-bg)}
.overlay{position:fixed;inset:0;z-index:2147483645;pointer-events:none}
.hl{position:fixed;border:2px solid var(--bad-fg);background:color-mix(in srgb,var(--bad-bg) 45%,transparent);border-radius:2px}
.sr{position:fixed;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.pn{width:310px;background:var(--bg);border:1px solid var(--line-strong);border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(0,0,0,.12)}
.drag{cursor:grab;touch-action:none}.drag:active{cursor:grabbing}
.lp{display:flex;align-items:center;gap:8px;background:var(--bg);border:1px solid var(--line-strong);border-radius:999px;padding:4px 14px 4px 0;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.1)}
.lp:hover{border-color:var(--fg-2)}
.lp.lift{transform:scale(1.03);border-color:var(--accent-line);border-width:1.5px}
.grip{align-self:stretch;display:flex;align-items:center;padding:0 6px 0 8px;color:var(--fg-2);border-right:1px solid var(--line);margin-right:2px;border-radius:999px 0 0 999px;cursor:grab}
.lp:hover .grip{background:var(--muted)}
.ico{border-radius:50%;background:var(--accent-bg);color:var(--accent-fg);display:flex;align-items:center;justify-content:center;flex:none}
.hd{display:flex;align-items:center;gap:10px;padding:10px 10px 0 10px}
.ttl{font-weight:600}
.tabs{display:flex;padding:0 6px;border-bottom:1px solid var(--line);margin-top:6px}
.tb{border:none;background:none;border-bottom:2px solid transparent;padding:8px 10px;font:inherit;font-weight:500;font-size:13px;color:var(--fg-2);cursor:pointer}
.tb.on{border-bottom-color:var(--accent-line);color:var(--fg)}
.body{padding:4px 12px 12px;max-height:min(60vh,440px);overflow-y:auto;overscroll-behavior:contain}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:none}
.val{display:flex;align-items:center;gap:8px}
.num{font-size:16px;font-weight:600}
.sub{font-size:12px;color:var(--fg-2)}
.faint{color:var(--fg-2);opacity:.8}
.pill{font-size:12px;padding:1px 8px;border-radius:999px;font-weight:500}
.bad{background:var(--bad-bg);color:var(--bad-fg)}.good{background:var(--good-bg);color:var(--good-fg)}
.ok{background:var(--warn-bg);color:var(--warn-fg)}.mut{background:var(--muted);color:var(--fg-2)}
.note{margin-top:10px;padding:8px 10px;border-radius:var(--ctl-radius);background:var(--muted);font-size:12px;color:var(--fg-2)}
.note.err{background:var(--bad-bg);color:var(--bad-fg)}
.attr{border-top:1px solid var(--line);padding-top:8px}
.sk{display:inline-block;background:var(--line-strong);border-radius:4px;height:12px;vertical-align:middle}
.pbar{height:4px;border-radius:2px;background:var(--line);overflow:hidden;margin:10px 0 6px}
.pbar i{display:block;height:100%;width:35%;background:var(--accent-line);border-radius:2px}
.btn{font:inherit;font-weight:500;font-size:13px;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);border-radius:var(--ctl-radius);padding:5px 12px;cursor:pointer}
.btn:hover{background:var(--muted)}
.btn.sm{padding:2px 8px;font-size:12px}
.btn.link{border:none;background:none;padding:2px 0;color:var(--fg-2)}
.btn.inline{color:inherit;text-decoration:underline;padding:0 0 0 4px}
.btn.icon{border:none;background:none;padding:4px 8px;color:var(--fg-2);display:flex}
.tbtn{font:inherit;font-weight:500;font-size:13px;text-align:left;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);border-radius:var(--ctl-radius);padding:6px 10px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;text-decoration:none}
.tbtn:hover{background:var(--muted)}
.cards{display:flex;gap:10px;padding-top:6px}
.card{flex:1;background:var(--muted);border-radius:var(--ctl-radius);padding:10px}
.card .n{font-size:20px;font-weight:600}
.links{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.opt{display:flex;align-items:center;gap:6px;margin-top:10px;font-size:12px;color:var(--fg-2)}
.err-blk{padding:8px 0;display:flex;gap:8px;align-items:flex-start}
.audit[data-hot]{background:var(--muted)}
@media (prefers-reduced-motion:no-preference){
  .lp{transition:transform .12s,border-color .12s}
  .dock.anim{transition:left .15s ease,top .15s ease}
  .spin{animation:rpw-sp 1s linear infinite}
  .sk{animation:rpw-pu 1.4s ease-in-out infinite}
  .pbar i{animation:rpw-sl 1.4s ease-in-out infinite}
}
@keyframes rpw-sp{to{transform:rotate(360deg)}}
@keyframes rpw-pu{0%,100%{opacity:1}50%{opacity:.45}}
@keyframes rpw-sl{0%{margin-left:-35%}100%{margin-left:100%}}
`;

// The one style sheet of the page. Colors, spacing, radius and type are tokens from `theme.ts` (light by default, dark only under data-theme); the rules below
// use only the tokens. Widget classes are `kw-*` (see `widgets.ts`); the older names (`card`, `meta`, `actions` ...) are used by the question and
// item screens. The page loads nothing from outside: no font file, no image, no `url()`.
//
// Contrast: text on --bg and --surface is at least 4.5:1 in both schemes; each state has a text label next to its color, so color is never the only signal.

/** The style of the page: tokens (light and dark), base, widgets, board. */
import { THEME_CSS } from './theme.js';

export const PAGE_STYLE = String.raw`
${THEME_CSS}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg); font: var(--fw-normal) var(--fs-md)/var(--lh-body) var(--font); overflow-x: hidden; }
main, header { max-width: 80rem; margin: 0 auto; padding: 0 var(--sp-4); }
header { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); padding-top: var(--sp-3); padding-bottom: var(--sp-2); flex-wrap: wrap; }
h1 { font-size: var(--fs-lg); line-height: var(--lh-tight); margin: 0; letter-spacing: .01em; }
h2 { font-size: var(--fs-xl); line-height: var(--lh-tight); font-weight: var(--fw-strong); margin: var(--sp-5) 0 var(--sp-3); }
h3 { font-size: var(--fs-md); line-height: var(--lh-tight); font-weight: var(--fw-strong); margin: var(--sp-4) 0 var(--sp-1); color: var(--muted); }
ul { list-style: none; margin: 0; padding: 0; }
p { margin: 0 0 var(--sp-1); overflow-wrap: anywhere; white-space: pre-line; }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.meta { color: var(--muted); font-size: var(--fs-sm); }
.card, .turn { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: var(--sp-25) var(--sp-3); margin-bottom: var(--sp-2); overflow-wrap: anywhere; box-shadow: var(--shadow); }
.me { font-weight: var(--fw-strong); }
.bot { color: var(--accent); }
.q { font-weight: var(--fw-strong); }
.actions { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin-top: var(--sp-2); }
button, input, textarea, select { font: inherit; color: inherit; max-width: 100%; }
button { min-height: 44px; padding: var(--sp-2) var(--sp-4); border-radius: var(--r-md); border: 1px solid var(--line-strong); background: var(--surface); cursor: pointer; overflow-wrap: anywhere; transition: background-color var(--t-fast), border-color var(--t-fast); }
button:hover:not(:disabled) { background: var(--surface-2); }
button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
button.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--accent); }
button:disabled { opacity: .5; cursor: default; }
input[type=text], input[type=password], textarea { width: 100%; padding: var(--sp-25) var(--sp-3); border-radius: var(--r-md); border: 1px solid var(--line-strong); background: var(--surface); }
textarea { min-height: 5.5rem; resize: vertical; }
form { display: grid; gap: var(--sp-2); }
.row { display: flex; gap: var(--sp-2); align-items: center; flex-wrap: wrap; }
.note { min-height: 1.4em; white-space: pre-line; font-size: var(--fs-sm); }
.note.bad, .bad { color: var(--bad); }
.ok { color: var(--ok); }
[hidden] { display: none !important; }
nav { display: flex; gap: var(--sp-1); align-items: center; flex-wrap: wrap; }
@media (max-width: 700px) { header { flex-wrap: nowrap; flex-direction: column; align-items: stretch; } nav { flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: thin; padding-bottom: var(--sp-1); } .navlink { flex: 0 0 auto; white-space: nowrap; } h2 { font-size: var(--fs-lg); } }
.navlink { padding: var(--sp-2) var(--sp-3); border-radius: var(--r-md); color: var(--fg); text-decoration: none; min-height: 44px; display: inline-flex; align-items: center; gap: var(--sp-15); transition: background-color var(--t-fast); }
.navlink:hover { background: var(--surface-2); }
.navlink.on { background: var(--accent); color: var(--accent-fg); }
.badge { background: var(--bad); color: var(--on-bad); border-radius: var(--r-pill); padding: 0 var(--sp-2); font-size: var(--fs-xs); }
.item-title { margin-top: var(--sp-2); }
.item-head { display: flex; align-items: baseline; gap: var(--sp-2); flex-wrap: wrap; }
.item-head .item-title { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.item-titleform { display: flex; gap: var(--sp-2); flex-wrap: wrap; align-items: center; flex: 1 1 100%; margin-top: var(--sp-2); }
.item-titleform input { flex: 1 1 16rem; min-width: 0; }
.back { display: inline-block; margin-top: var(--sp-2); }

/* widgets (widgets.ts) */
.kw-icon { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.kw-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-15); }
.kw-btn--ghost { border-color: transparent; background: transparent; color: var(--muted); }
.kw-btn--primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.kw-badge { display: inline-flex; align-items: center; font-size: var(--fs-xs); font-weight: var(--fw-strong); line-height: 1.5; border: 1px solid var(--line-strong); color: var(--muted); border-radius: var(--r-sm); padding: 0 var(--sp-15); }
.kw-badge--ok { border-color: var(--ok); color: var(--ok); }
.kw-badge--warn { border-color: var(--s-waiting); color: var(--s-waiting); }
.kw-badge--bad { border-color: var(--bad); color: var(--bad); }
.kw-badge--accent { border-color: var(--accent); color: var(--accent); }
.kw-badge--state-mine { border-color: var(--s-mine); color: var(--s-mine); }
.kw-badge--state-running { border-color: var(--s-running); color: var(--s-running); }
.kw-badge--state-waiting { border-color: var(--s-waiting); color: var(--s-waiting); }
.kw-badge--state-ready { border-color: var(--s-ready); color: var(--s-ready); }
.kw-badge--state-backlog { border-color: var(--s-backlog); color: var(--s-backlog); }
.kw-badge--state-held { border-color: var(--s-held); color: var(--s-held); }
.kw-badge--state-done { border-color: var(--s-done); color: var(--s-done); }
.kw-field { display: grid; gap: var(--sp-1); min-width: 0; align-content: start; }
.kw-label { font-size: var(--fs-xs); font-weight: var(--fw-strong); color: var(--muted); }
.kw-select { min-height: 44px; padding: 0 var(--sp-3); border-radius: var(--r-md); border: 1px solid var(--line-strong); background: var(--surface); cursor: pointer; width: 100%; }
.kw-seg { display: inline-flex; border: 1px solid var(--line-strong); border-radius: var(--r-md); overflow: hidden; background: var(--surface); }
.kw-seg__btn { display: inline-flex; align-items: center; gap: var(--sp-15); border: 0; border-radius: 0; min-height: 44px; padding: 0 var(--sp-3); background: transparent; flex: 1; justify-content: center; white-space: nowrap; }
.kw-seg__btn + .kw-seg__btn { border-left: 1px solid var(--line-strong); }
.kw-seg__btn[aria-pressed="true"] { background: var(--accent); color: var(--accent-fg); }
.kw-seg__btn[aria-pressed="true"]:hover:not(:disabled) { background: var(--accent); }
.kw-chips { display: flex; flex-wrap: wrap; gap: var(--sp-15); }
.kw-chip { display: inline-flex; align-items: center; gap: var(--sp-15); min-height: 44px; padding: 0 var(--sp-3); border-radius: var(--r-pill); border: 1px solid var(--line-strong); background: var(--surface); }
.kw-chip__n { font-size: var(--fs-xs); color: var(--muted); min-width: 1ch; }
.kw-chip[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); color: var(--fg); font-weight: var(--fw-strong); }
.kw-chip[aria-pressed="true"] .kw-chip__n { color: var(--fg); }
.kw-search { display: flex; align-items: center; gap: var(--sp-15); min-height: 44px; border: 1px solid var(--line-strong); border-radius: var(--r-md); background: var(--surface); padding: 0 var(--sp-1) 0 var(--sp-3); color: var(--muted); }
.kw-search:focus-within { outline: 2px solid var(--focus); outline-offset: 2px; }
.kw-search__input { flex: 1; min-width: 0; border: 0; background: transparent; outline: 0; min-height: 40px; color: var(--fg); }
.kw-search__clear { min-height: 44px; width: 44px; padding: 0; }
.kw-empty { text-align: center; padding: var(--sp-6) var(--sp-4); border: 1px dashed var(--line-strong); border-radius: var(--r); color: var(--muted); }
.kw-empty__title { font-weight: var(--fw-strong); color: var(--fg); }

/* module pages (pages-view.ts) */
.kw-cli { color: var(--muted); font-size: var(--fs-sm); margin: 0 0 var(--sp-3); }
.kw-cli code { font-family: var(--mono); background: var(--surface-2); border: 1px solid var(--line); border-radius: var(--r-sm); padding: var(--sp-0) var(--sp-15); color: var(--fg); overflow-wrap: anywhere; }
.kw-panel { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: var(--sp-3); margin-bottom: var(--sp-3); box-shadow: var(--shadow); min-width: 0; }
.kw-panel h3 { margin: 0 0 var(--sp-2); color: var(--fg); font-size: var(--fs-md); }
.kw-todo-actions, .kw-todo-dismiss { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2); margin-top: var(--sp-2); }
.kw-todo-actions input, .kw-todo-dismiss input { min-height: 44px; font-size: var(--fs-md); flex: 1 1 12em; }
.kw-todo-actions .kw-btn, .kw-todo-dismiss .kw-btn { min-height: 44px; }
.kw-own-hint { flex: 1 1 100%; margin: 0; }
.kw-own-answer { white-space: pre-wrap; overflow-wrap: anywhere; }
.kw-card { display: grid; gap: var(--sp-2); margin: var(--sp-2) 0; }
.kw-card-row { line-height: 1.5; overflow-wrap: anywhere; }
.kw-card-row.bad { color: var(--bad); }
.kw-card-label { margin-right: var(--sp-2); color: var(--muted); font-weight: var(--fw-strong); }
.kw-card-list { margin: var(--sp-1) 0 0; padding-left: 1.2em; }
.kw-card-list > li + li { margin-top: var(--sp-2); }
.kw-card-note { color: var(--muted); }
.kw-back { display: inline-flex; align-items: center; min-height: 44px; margin-bottom: var(--sp-2); }
.kw-rmgroups { display: grid; gap: var(--sp-3); margin-top: var(--sp-3); }
.kw-rmgroup { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow); min-width: 0; }
.kw-rmgroup > summary { display: flex; align-items: center; gap: var(--sp-2); min-height: 44px; padding: 0 var(--sp-3); cursor: pointer; font-weight: var(--fw-bold); }
.kw-rmgroup__name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.kw-rmgroup__n { color: var(--muted); font-weight: var(--fw-normal); }
.kw-rmrow { display: flex; align-items: flex-start; gap: var(--sp-3); min-height: 44px; padding: var(--sp-2) var(--sp-3); border-top: 1px solid var(--line); color: var(--fg); text-decoration: none; }
.kw-rmrow:hover { background: var(--surface-2); }
.kw-rmrow__rank { flex: 0 0 2.2em; color: var(--muted); font-variant-numeric: tabular-nums; text-align: right; }
.kw-rmrow__main { flex: 1; min-width: 0; display: grid; gap: var(--sp-0); }
.kw-rmrow__title { font-weight: var(--fw-strong); overflow-wrap: anywhere; }
.kw-rmrow__meta, .kw-rmrow__now { color: var(--muted); font-size: var(--fs-sm); overflow-wrap: anywhere; }
.kw-rmrow__side { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: var(--sp-2); max-width: 40%; }
.kw-rmrow__num { color: var(--muted); font-size: var(--fs-sm); white-space: nowrap; }
.kw-toolbar--open .kw-rmmore { grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--sp-2); }
@media (max-width: 600px) { .kw-rmrow { flex-wrap: wrap; } .kw-rmrow__side { max-width: none; justify-content: flex-start; flex-basis: 100%; padding-left: 2.2em; } }
.htmlframe { display: block; width: 100%; height: 80vh; min-height: 24rem; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--frame-bg); color-scheme: light; }
.mediaview { display: block; max-width: 100%; max-height: 70vh; margin-top: 0.5rem; border-radius: var(--r-md); }
.doc-plain{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:8px 0}
.md { overflow-wrap: anywhere; }
.md > :last-child { margin-bottom: 0; }
.md p { margin: 0 0 var(--sp-3); white-space: normal; }
.md { max-width: var(--measure); line-height: var(--lh-body); }
.md .md-h { margin: var(--sp-5) 0 var(--sp-2); color: var(--fg); font-weight: var(--fw-strong); line-height: var(--lh-tight); }
.md > .md-h:first-child { margin-top: 0; }
.md .md-h1 { font-size: var(--fs-2xl); padding-bottom: var(--sp-2); border-bottom: 1px solid var(--line); }
.md .md-h2 { font-size: var(--fs-xl); padding-bottom: var(--sp-1); border-bottom: 1px solid var(--line); }
.md .md-h3 { font-size: var(--fs-lg); }
.md .md-h4 { font-size: var(--fs-md); }
.md .md-h5, .md .md-h6 { font-size: var(--fs-sm); color: var(--muted); text-transform: none; }
.md .md-list { list-style: revert; margin: 0 0 var(--sp-2); padding-left: 1.4rem; }
.md .md-list .md-list { margin: var(--sp-1) 0 0; }
.md .md-list li { margin: var(--sp-1) 0; }
.md .md-code { font-family: ui-monospace, SFMono-Regular, Consolas, Menlo, monospace; font-size: var(--fs-code); padding: var(--sp-0) var(--sp-1); border-radius: var(--r-xs); background: var(--surface-2); border: 1px solid var(--line); }
.md .md-pre { margin: 0 0 var(--sp-2); padding: var(--sp-2) var(--sp-3); border-radius: var(--r-md); background: var(--surface-2); border: 1px solid var(--line); overflow-x: auto; white-space: pre; font-size: var(--fs-sm); line-height: 1.45; }
.md .md-pre code { font-family: ui-monospace, SFMono-Regular, Consolas, Menlo, monospace; }
.md .md-quote { margin: 0 0 var(--sp-2); padding: 0 var(--sp-3); border-left: 3px solid var(--line-strong); color: var(--muted); }
.md .md-hr { border: 0; border-top: 1px solid var(--line); margin: var(--sp-2) 0; }
.md .md-tablewrap { overflow-x: auto; margin: 0 0 var(--sp-2); }
.md .md-table { border-collapse: collapse; font-size: var(--fs-sm); }
.md .md-table th, .md .md-table td { border: 1px solid var(--line); padding: var(--sp-1) var(--sp-2); vertical-align: top; text-align: left; }
.md .md-table th { background: var(--surface-2); font-weight: var(--fw-strong); }
.kw-goal { margin: 0 0 var(--sp-2); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg); }
.kw-editable { display: block; }
.kw-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.kw-editform { display: flex; flex-wrap: wrap; gap: var(--sp-2); align-items: flex-start; }
.kw-edit { flex: 1 1 100%; width: 100%; box-sizing: border-box; min-height: 44px; padding: var(--sp-2) var(--sp-3); font: inherit; }
.kw-editform .kw-goal, .kw-editform .note { flex: 1 1 100%; }
.kw-panel h4 { margin: var(--sp-3) 0 var(--sp-1); font-size: var(--fs-sm); color: var(--muted); }
.kw-tablewrap { overflow-x: auto; }
.kw-table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
.kw-table th { text-align: left; color: var(--muted); font-weight: var(--fw-strong); font-size: var(--fs-xs); padding: var(--sp-15) var(--sp-2); border-bottom: 1px solid var(--line-strong); white-space: nowrap; }
.kw-table td { padding: var(--sp-2); border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
.kw-table tr:last-child td { border-bottom: 0; }
.kw-kv { display: grid; grid-template-columns: minmax(8rem, max-content) 1fr; gap: var(--sp-1) var(--sp-3); margin: 0; }
.kw-kv dt { color: var(--muted); font-size: var(--fs-sm); }
.kw-kv dd { margin: 0; overflow-wrap: anywhere; }
.kw-pagehead { display: flex; align-items: baseline; justify-content: space-between; gap: var(--sp-2); flex-wrap: wrap; }
.kw-rptabs { display: flex; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.kw-rptab { display: inline-flex; align-items: center; min-height: 44px; padding: 0 var(--sp-4); border: 1px solid var(--line); border-radius: var(--r); color: var(--fg); text-decoration: none; background: var(--surface); }
.kw-rptab.on { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.kw-rpsince { display: grid; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.kw-rplist { margin: 0; padding-left: var(--sp-4); display: grid; gap: var(--sp-1); overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .kw-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .kw-table, .kw-table tbody, .kw-table tr, .kw-table td { display: block; width: 100%; }
  .kw-table tr { border-bottom: 1px solid var(--line-strong); padding: var(--sp-1) 0; }
  .kw-table td { border: 0; padding: var(--sp-0) 0; }
  .kw-table td::before { content: attr(data-label) ": "; color: var(--muted); font-size: var(--fs-sm); }
  .kw-kv { grid-template-columns: 1fr; }
  .kw-kv dd { margin-bottom: var(--sp-2); }
}

/* board toolbar and groups (board-view.ts) */
.kw-toolbar { display: grid; gap: var(--sp-3); background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: var(--sp-3); margin-bottom: var(--sp-3); box-shadow: var(--shadow); }
.kw-toolbar__top { display: grid; grid-template-columns: 1fr auto auto; gap: var(--sp-3); align-items: end; }
.kw-toolbar__more { display: none; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--sp-3); }
.kw-toolbar--open .kw-toolbar__more { display: grid; }
.kw-field--wide { grid-column: 1 / -1; }
.kw-toolbar__foot { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); flex-wrap: wrap; }
.kw-count { margin: 0; color: var(--muted); font-size: var(--fs-sm); }
.kw-board { display: grid; gap: var(--sp-2); align-items: start; }
.kw-board--columns { grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); }
.kw-board--list { grid-template-columns: minmax(0, 1fr); }
.kw-group { background: var(--surface-2); border: 1px solid var(--line); border-radius: var(--r); padding: var(--sp-2); min-width: 0; }
.kw-group.mine { border: 2px solid var(--accent); }
.kw-group__head { display: flex; align-items: center; gap: var(--sp-2); width: 100%; min-height: 44px; border: 0; background: transparent; text-align: left; font-weight: var(--fw-bold); padding: 0 var(--sp-1); }
.kw-group__head:hover:not(:disabled) { background: transparent; }
.kw-group__name { flex: 1; min-width: 0; }
.kw-group__n { font-weight: var(--fw-strong); font-size: var(--fs-sm); color: var(--muted); border: 1px solid var(--line-strong); border-radius: var(--r-pill); padding: 0 var(--sp-2); }
.kw-group__more { width: 100%; margin-top: var(--sp-1); }
.kw-group__none { padding: 0 var(--sp-1); }
.card.link { display: block; text-decoration: none; color: inherit; padding: var(--sp-2) var(--sp-25); margin-bottom: var(--sp-15); border-left: 4px solid var(--line-strong); transition: border-color var(--t-fast), background-color var(--t-fast); }
.card.link:hover { border-color: var(--accent); background: var(--accent-soft); }
.card.link .ct { display: block; font-weight: var(--fw-strong); overflow-wrap: anywhere; }
.card.link .meta { display: block; }
.kw-task--mine { border-left-color: var(--s-mine); }
.kw-task--running { border-left-color: var(--s-running); }
.kw-task--waiting { border-left-color: var(--s-waiting); }
.kw-task--ready { border-left-color: var(--s-ready); }
.kw-task--backlog { border-left-color: var(--s-backlog); }
.kw-task--held { border-left-color: var(--s-held); }
.kw-task--done { border-left-color: var(--s-done); }
.kw-task__tags { display: flex; flex-wrap: wrap; gap: var(--sp-1); margin-top: var(--sp-1); }
.kw-task__tags:empty { display: none; }
@media (max-width: 700px) {
  .kw-toolbar__top { grid-template-columns: 1fr auto; }
  .kw-toolbar__top .kw-field:nth-child(2) { display: none; }
  .kw-board--columns { grid-template-columns: minmax(0, 1fr); }
}
/* page hierarchy (widgets.ts: statusLine, kpiStrip, section, row, pill, who); docs/design/web-ux/web-ux.md */
.kw-status { font-size: var(--fs-lg); line-height: 1.45; margin: var(--sp-2) 0 var(--sp-3); white-space: normal; }
.kw-status b { font-weight: var(--fw-bold); }
.kw-kpis { display: flex; flex-wrap: wrap; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow); overflow: hidden; margin-bottom: var(--sp-4); }
.kw-kpis__item { flex: 1 1 8rem; display: flex; min-width: 0; border-right: 1px solid var(--line); }
.kw-kpis__item:last-child { border-right: 0; }
.kw-kpi { position: relative; flex: 1; display: grid; gap: var(--sp-0); align-content: center; min-height: 64px; padding: var(--sp-2) var(--sp-4); color: var(--fg); text-decoration: none; }
button.kw-kpi { border: 0; border-radius: 0; background: transparent; text-align: left; min-height: 64px; padding: var(--sp-2) var(--sp-4); }
button.kw-kpi:hover:not(:disabled) { background: var(--surface-2); }
button.kw-kpi[aria-pressed="true"] { background: var(--surface-2); box-shadow: inset 0 -3px 0 var(--accent); }
.kw-board-head { margin-bottom: var(--sp-4); }
.kw-board-head:empty { display: none; }
.kw-kpi__n { font-size: var(--fs-2xl); font-weight: var(--fw-bold); line-height: 1.1; font-variant-numeric: tabular-nums; }
.kw-kpi__label { font-size: var(--fs-sm); color: var(--muted); }
.kw-kpi--zero .kw-kpi__n { color: var(--muted); font-weight: var(--fw-strong); }
.kw-kpi--bad .kw-kpi__n { color: var(--bad); }
.kw-kpi--warn .kw-kpi__n { color: var(--warn); }
.kw-kpi--accent .kw-kpi__n { color: var(--accent); }
.kw-kpi--bad::before, .kw-kpi--warn::before, .kw-kpi--accent::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: var(--bad); }
.kw-kpi--warn::before { background: var(--warn); }
.kw-kpi--accent::before { background: var(--accent); }
.kw-secs { display: grid; gap: var(--sp-3); }
.kw-sec { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow); min-width: 0; scroll-margin-top: var(--sp-4); }
.kw-sec--quiet { background: transparent; box-shadow: none; border-style: dashed; }
.kw-sec--bad { border-left: 3px solid var(--bad); }
.kw-sec--warn { border-left: 3px solid var(--warn); }
.kw-sec--accent { border-left: 3px solid var(--accent); }
.kw-sec__head { list-style: none; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: var(--sp-3); align-items: center; min-height: 52px; padding: var(--sp-2) var(--sp-4); cursor: pointer; border-radius: var(--r); }
.kw-sec__head::-webkit-details-marker { display: none; }
.kw-sec__head:hover { background: var(--surface-2); }
.kw-sec[open] > .kw-sec__head { border-bottom: 1px solid var(--line); border-radius: var(--r) var(--r) 0 0; }
.kw-sec__chev { display: inline-flex; color: var(--muted); transition: transform var(--t-fast); }
.kw-sec[open] .kw-sec__chev { transform: rotate(90deg); }
.kw-sec__name { display: flex; align-items: baseline; gap: var(--sp-2); min-width: 0; font-weight: var(--fw-bold); }
.kw-sec__title { overflow-wrap: anywhere; }
.kw-sec__n { color: var(--muted); font-weight: var(--fw-strong); font-variant-numeric: tabular-nums; }
.kw-sec__sum { color: var(--muted); font-size: var(--fs-sm); text-align: right; }
.kw-sec__body { padding: var(--sp-1) 0; }
.kw-sec__empty { padding: var(--sp-3) var(--sp-4); color: var(--muted); margin: 0; }
.kw-more { padding: var(--sp-1) var(--sp-4) var(--sp-2); border-top: 1px solid var(--line); }
.kw-fold { border-top: 1px solid var(--line); }
.kw-subrows { padding-left: var(--sp-6, var(--sp-5)); border-top: 1px dashed var(--line); }
.kw-subrows > .kw-row { min-height: 40px; border-top: 0; font-size: var(--fs-sm); }
.kw-fold__sum { padding: var(--sp-3) var(--sp-4); color: var(--muted); font-size: var(--fs-sm); font-weight: var(--fw-strong); cursor: pointer; }
.kw-fold__sum:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.kw-sub { display: flex; justify-content: space-between; gap: var(--sp-2); margin: 0; padding: var(--sp-3) var(--sp-4) var(--sp-1); color: var(--muted); font-size: var(--fs-sm); font-weight: var(--fw-strong); }
.kw-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-3); align-items: center; min-height: 48px; padding: var(--sp-2) var(--sp-4); border-top: 1px solid var(--line); color: var(--fg); text-decoration: none; }
.kw-row--lead { grid-template-columns: auto minmax(0, 1fr) auto; }
.kw-sec__body > .kw-row:first-child, .kw-sub + .kw-row { border-top: 0; }
a.kw-row:hover { background: var(--surface-2); }
.kw-row__main { display: grid; gap: var(--sp-0); min-width: 0; }
.kw-row__title { font-weight: var(--fw-medium); overflow-wrap: anywhere; }
.kw-row__id { color: var(--muted); font-weight: var(--fw-normal); font-variant-numeric: tabular-nums; margin-right: var(--sp-15); }
.kw-row__mark { font-size: var(--fs-xs); font-weight: var(--fw-bold); color: var(--accent); border: 1px solid var(--accent); border-radius: var(--r-sm); padding: 0 var(--sp-1); margin-right: var(--sp-15); vertical-align: 1px; }
.kw-row__meta { color: var(--muted); font-size: var(--fs-sm); overflow-wrap: anywhere; white-space: normal; }
a.kw-row__id[href], a.kw-row__meta[href] { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
a.kw-row__id[href]:focus-visible, a.kw-row__meta[href]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.kw-row__side { display: flex; align-items: center; justify-content: flex-end; gap: var(--sp-2); color: var(--muted); font-size: var(--fs-sm); white-space: nowrap; }
.kw-pill { --c: var(--s-backlog); display: inline-flex; align-items: center; gap: var(--sp-15); height: 24px; padding: 0 var(--sp-2) 0 var(--sp-2); border-radius: var(--r-pill); font-size: var(--fs-sm); font-weight: var(--fw-strong); color: var(--c); background: color-mix(in srgb, var(--c) 12%, transparent); white-space: nowrap; }
.kw-pill::before { content: ""; width: 7px; height: 7px; border-radius: var(--r-round); background: var(--c); flex: none; box-sizing: border-box; }
.kw-pill--backlog { --c: var(--s-backlog); } .kw-pill--ready { --c: var(--s-ready); } .kw-pill--running { --c: var(--s-running); } .kw-pill--review { --c: var(--s-review); }
.kw-pill--waiting { --c: var(--s-waiting); } .kw-pill--held { --c: var(--s-held); } .kw-pill--done { --c: var(--s-done); }
.kw-pill--waiting::before { background: transparent; border: 2px solid var(--c); width: 8px; height: 8px; }
.kw-pill--held::before { border-radius: var(--r-xs); }
.kw-pill--running::before { animation: kw-pulse 1.6s ease-in-out infinite; }
@keyframes kw-pulse { 50% { opacity: .35; } }
.kw-who { display: inline-flex; align-items: center; gap: var(--sp-1); height: 24px; padding: 0 var(--sp-2) 0 var(--sp-0); border-radius: var(--r-pill); border: 1px solid var(--line-strong); background: var(--surface); color: var(--fg); font-size: var(--fs-sm); font-weight: var(--fw-medium); white-space: nowrap; }
.kw-who__g { width: 18px; height: 18px; border-radius: var(--r-round); display: inline-grid; place-items: center; font-size: var(--fs-xs); font-weight: var(--fw-bold); background: var(--muted); color: var(--surface); }
.kw-who--owner { background: var(--as-owner); border-color: var(--as-owner); color: var(--as-owner-fg); }
.kw-who--owner .kw-who__g { background: var(--as-owner-fg); color: var(--as-owner); }
.kw-who--kim .kw-who__g { background: var(--accent); color: var(--accent-fg); }
.kw-who--session .kw-who__g { border-radius: var(--r-xs); }
.kw-who--person .kw-who__g { background: var(--s-ready); }
.kw-warnings { border: 1px solid var(--bad); background: var(--bad-soft); border-radius: var(--r); padding: var(--sp-3) var(--sp-4); margin-bottom: var(--sp-3); }
.kw-warnings p { color: var(--fg); }
@media (max-width: 700px) {
  .kw-status { font-size: var(--fs-md); }
  .kw-kpis__item { flex: 1 1 33%; border-bottom: 1px solid var(--line); }
  .kw-kpi, button.kw-kpi { min-height: 60px; padding: var(--sp-2) var(--sp-3); }
  .kw-kpi__n { font-size: var(--fs-lg); }
  .kw-sec__head { padding: var(--sp-2) var(--sp-3); }
  .kw-sec__sum { display: none; }
  .kw-row, .kw-row--lead { grid-template-columns: minmax(0, 1fr) auto; padding: var(--sp-2) var(--sp-3); }
  .kw-row__title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
  .kw-row__meta { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kw-row--lead > .kw-pill { grid-column: 1 / -1; justify-self: start; }
  .kw-subrows { padding-left: var(--sp-3); }
  .kw-subrows > .kw-row--lead { grid-template-columns: auto minmax(0, 1fr) auto; }
  .kw-subrows > .kw-row--lead > .kw-pill { grid-column: auto; }
  .kw-row__side .kw-who__t { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; } /* hidden on screen, still read aloud */
  .kw-who { padding-right: var(--sp-0); }
  .kw-sub { padding: var(--sp-3) var(--sp-3) var(--sp-1); }
}
/* the overview page (overview-view.ts): decisions and machines side by side, the roadmaps below in columns; on a narrow screen one under the other */
.kw-company #nav-badge, .kw-company #answers-open, .kw-company #flash { display: none !important; }
.kw-fb { max-width: var(--measure); }
.kw-fb-list { list-style: none; padding: 0; }
.kw-fb .kw-card-list { list-style: disc; }
.kw-fb-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--sp-2); padding: var(--sp-25) 0; cursor: pointer; }
.kw-fb-head::before { content: '+'; font-weight: var(--fw-bold); }
details[open] > .kw-fb-head::before { content: '-'; }
.kw-fb-head > .q { flex: 1 1 12rem; margin: 0; overflow-wrap: anywhere; }
.kw-fb-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.kw-fb-link { display: inline-block; padding: var(--sp-25) 0; font-weight: var(--fw-strong); }
.kw-fb-sent { padding: var(--sp-2) var(--sp-3); background: var(--surface-2); border-radius: var(--r-md); }
.kw-fb-field { min-height: 11rem; max-height: 60vh; field-sizing: content; }
.kw-fb-other { padding: var(--sp-2) var(--sp-3); margin: 0 0 var(--sp-3); border: 1px solid var(--warn); border-radius: var(--r-md); }
.kw-fb-bar { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2); padding: var(--sp-3) 0; background: var(--bg); border-top: 1px solid var(--line); }
.kw-fb-bar > strong { flex: 1 1 auto; }
.kw-fb-bar > p { flex: 1 1 100%; margin: 0; }
.kw-ov-grid { display: grid; gap: var(--sp-4); align-items: start; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); margin: var(--sp-3) 0; }
@media (max-width: 899px) { .kw-ov-grid { grid-template-columns: minmax(0, 1fr); } }
.kw-ov-pane { min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow); }
.kw-ov-pane > h3 { margin: 0; padding: var(--sp-3) var(--sp-3) var(--sp-2); color: var(--fg); font-size: var(--fs-lg); }
.kw-ov-row { display: grid; gap: var(--sp-1); margin: 0; padding: var(--sp-2) var(--sp-3); border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.kw-ov-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2); min-width: 0; }
.kw-ov-tools { padding: var(--sp-2) var(--sp-3); }
.kw-ov-tags { gap: var(--sp-1); }
.kw-ov-link { display: inline-block; padding: var(--sp-25) 0; margin: calc(-1 * var(--sp-15)) 0; min-width: 0; font-weight: var(--fw-strong); overflow-wrap: anywhere; }
.kw-ov-use { display: grid; gap: var(--sp-0); justify-items: start; }
.kw-ov-wide { grid-column: 1 / -1; }
.kw-ov-roads { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr)); }
.kw-ov-roads > .kw-ov-row { align-content: start; }
.kw-ov-new { display: grid; gap: var(--sp-0); padding: var(--sp-1) 0; color: var(--fg); text-decoration: none; }
.kw-ov-new:hover .kw-ov-new__line { text-decoration: underline; }
.kw-ov-new__line { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.kw-ov-fold > summary { padding: var(--sp-25) 0; cursor: pointer; }
.kw-ov-stopped > summary { color: var(--muted); }
.kw-ov-rest > summary { padding: var(--sp-25) var(--sp-3); border-top: 1px solid var(--line); cursor: pointer; }
.kw-ov-note { margin: var(--sp-2) 0 0; }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; scroll-behavior: auto !important; } }
`;

// The one token file of the page: every color, font, size, space, radius and shadow the style sheet uses is a CSS variable set here.
// Light is the theme of the page whatever the setting of the system. Dark is a slot: it applies only when the root carries
// `data-theme="dark"` (set by `THEME_SCRIPT` from the address `?theme=dark` or the saved choice). Another theme is one more block here.

/** The tokens that do not change with the theme: type scale, space, radius, motion. */
const SHARED = `
  --font: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans KR", "Malgun Gothic", sans-serif;
  --mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
  --fs-xs: .75rem; --fs-sm: .85rem; --fs-md: 1rem; --fs-lg: 1.15rem; --fs-xl: 1.4rem; --fs-2xl: 1.75rem;
  --fs-code: .88em; --lh-tight: 1.25; --lh-body: 1.55; --fw-normal: 400; --fw-medium: 500; --fw-strong: 600; --fw-bold: 700;
  --r-xs: 4px; --r-sm: 6px; --r-md: 8px; --r: 10px; --r-pill: 999px; --r-round: 50%;
  --sp-0: 2px; --sp-1: 4px; --sp-15: 6px; --sp-25: 10px; --sp-2: 8px; --sp-3: 12px; --sp-4: 16px; --sp-5: 24px; --sp-6: 36px;
  --measure: 46rem; --t-fast: 150ms;`;

/** The light theme: the default. */
const LIGHT = `
  --bg: #f6f7f9; --surface: #ffffff; --surface-2: #eef1f5; --line: #d3d9e1; --line-strong: #aab3bf;
  --fg: #16202c; --muted: #4f5b69;
  --accent: #1c5ccc; --accent-fg: #ffffff; --accent-soft: #e4edfc;
  --bad: #b3261e; --on-bad: #ffffff; --ok: #17692f;
  --s-mine: #b42318; --s-running: #1c5ccc; --s-waiting: #8a5a00; --s-ready: #17692f; --s-backlog: #4f5b69; --s-held: #8a3c6c; --s-done: #3a6b4a; --s-review: #5d3fc2;
  --warn: #955800; --bad-soft: #fdecea; --warn-soft: #fdf3e1; --sunken: #e6eaf0; --as-owner: #16202c; --as-owner-fg: #ffffff;
  --frame-bg: #ffffff; --focus: #1c5ccc; --shadow: 0 1px 2px rgba(16, 24, 40, .06);`;

/** The dark theme: a slot, selected only by `data-theme="dark"`. */
const DARK = `
  --bg: #101317; --surface: #181d23; --surface-2: #20262e; --line: #333b46; --line-strong: #566170;
  --fg: #e8ecf1; --muted: #a3afbd;
  --accent: #7aa8f7; --accent-fg: #0b1220; --accent-soft: #1d2b46;
  --bad: #ff8a80; --on-bad: #1a0b0a; --ok: #7bd896;
  --s-mine: #ff9a8f; --s-running: #7aa8f7; --s-waiting: #f0b955; --s-ready: #7bd896; --s-backlog: #a3afbd; --s-held: #f09ccc; --s-done: #8bc79d; --s-review: #b9a4ff;
  --warn: #f0b955; --bad-soft: #3a1b1a; --warn-soft: #33270f; --sunken: #12161b; --as-owner: #e8ecf1; --as-owner-fg: #101317;
  --frame-bg: #ffffff; --focus: #7aa8f7; --shadow: none;`;

/** The token blocks of the style sheet: light on the root, dark under the attribute. */
export const THEME_CSS = `:root {
  color-scheme: light;${SHARED}${LIGHT}
}
:root[data-theme="dark"] {
  color-scheme: dark;${DARK}
}`;

/** Picks the theme before the first paint: `?theme=dark|light` in the address (saved), else the saved choice, else light. Never the system setting. */
export const THEME_SCRIPT = `(function () {
  var t = '';
  try { var m = /[?&]theme=(dark|light)\\b/.exec(location.search); if (m) { t = m[1]; localStorage.setItem('kim-theme', t); } else t = localStorage.getItem('kim-theme') || ''; } catch (e) { }
  if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
})();`;

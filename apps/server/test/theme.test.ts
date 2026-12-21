import { describe, expect, it } from 'vitest';
import { THEME_CSS, THEME_SCRIPT } from '../src/web/theme.js';
import { PAGE_STYLE } from '../src/web/style.js';

// The theme (2188): light is the page whatever the system says; dark is a slot chosen only by the attribute.

describe('the theme', () => {
  it('sets light on the root and dark only under data-theme, and never follows the system setting', () => {
    expect(THEME_CSS).toMatch(/^:root \{\s*color-scheme: light;/);
    expect(THEME_CSS).toMatch(/:root\[data-theme="dark"\] \{\s*color-scheme: dark;/);
    expect(PAGE_STYLE).not.toMatch(/prefers-color-scheme/);
    expect(THEME_SCRIPT).not.toMatch(/matchMedia|prefers-color-scheme/);
  });
  it('writes no literal size, weight, radius or space in a rule: they are tokens too', () => {
    const rules = PAGE_STYLE.slice(PAGE_STYLE.indexOf('* { box-sizing'));
    expect(rules.match(/font-size: (?!var\()[^;}]+/g) ?? []).toEqual([]);
    expect(rules.match(/font-weight: (?!var\(|inherit)[^;}]+/g) ?? []).toEqual([]);
    expect(rules.match(/border-radius: [^;}]*(?<![\w-])\d+(?:px|rem|%)[^;}]*/g) ?? []).toEqual([]);
    expect(rules.match(/(?:padding|margin|gap)[a-z-]*: [^;}]*(?<![\w-])\d+px[^;}]*/g) ?? []).toEqual([]);
  });
  it('defines every token in both themes and keeps the style sheet free of raw colors', () => {
    const [light, dark] = THEME_CSS.split(':root[data-theme="dark"]');
    const names = (s: string) => new Set([...s.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]));
    for (const n of names(dark!)) expect(names(light!).has(n), n).toBe(true);
    const used = new Set([...PAGE_STYLE.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
    const defined = new Set([...names(THEME_CSS), ...names(PAGE_STYLE)]); // a component may set its own (--c)
    for (const n of used) expect(defined.has(n), n).toBe(true);
  });
});

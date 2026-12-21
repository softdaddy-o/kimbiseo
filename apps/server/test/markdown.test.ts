import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { MARKDOWN_SCRIPT } from '../src/web/markdown.js';

// The reading pattern of the web (1995): the tree of a text, and the elements built from it. The tree needs no DOM; the elements are checked in jsdom.

const ctx: Record<string, any> = {};
runInNewContext(MARKDOWN_SCRIPT, { window: ctx, globalThis: ctx });
const M = ctx.KimMarkdown;
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
const parse = (s: string) => plain(M.parse(s));
const text = (v: string) => ({ t: 'text', v });
const dom = new JSDOM('<!doctype html><body></body>');
const html = (s: string) => M.render(s, dom.window.document).innerHTML as string;

describe('line breaks', () => {
  it('keeps each line break of a paragraph and splits paragraphs at a blank line', () => {
    expect(parse('one\ntwo\r\nthree\n\nnext')).toEqual([
      { t: 'p', c: [text('one'), { t: 'br' }, text('two'), { t: 'br' }, text('three')] },
      { t: 'p', c: [text('next')] },
    ]);
  });
  it('gives nothing for an empty or missing text', () => {
    expect(parse('')).toEqual([]);
    expect(parse('  \n \n')).toEqual([]);
    expect(plain(M.parse(null))).toEqual([]);
    expect(plain(M.parse(undefined))).toEqual([]);
  });
});

describe('lists', () => {
  it('reads bullets, numbers and nesting by indent, and keeps the first number', () => {
    const t = parse('- a\n- b\n  - b1\n  - b2\n- c\n\n3. x\n4. y');
    expect(t[0].t).toBe('ul');
    expect(t[0].items.map((i: any) => i.c)).toEqual([[text('a')], [text('b')], [text('c')]]);
    expect(t[0].items[1].kids[0].items.map((i: any) => i.c)).toEqual([[text('b1')], [text('b2')]]);
    expect(t[1]).toMatchObject({ t: 'ol', start: 3 });
    expect(t[1].items).toHaveLength(2);
  });
  it('reads checkboxes and joins an indented continuation line with a break', () => {
    const t = parse('- [x] done\n- [ ] open\n- text\n  more');
    expect(t[0].items.map((i: any) => i.check)).toEqual(['done', 'open', null]);
    expect(t[0].items[2].c).toEqual([text('text'), { t: 'br' }, text('more')]);
  });
  it('does not make a list of a date at the start of a line, and a bullet may follow a paragraph line', () => {
    expect(parse('2026. 12. 14. started')[0].t).toBe('p');
    expect(parse('items:\n- a\n- b').map((b: any) => b.t)).toEqual(['p', 'ul']);
  });
  it('a rule is not a list', () => {
    expect(parse('* * *')).toEqual([{ t: 'hr' }]);
  });
});

describe('inline marks', () => {
  it('reads bold, italic and code, and leaves a lone star and snake_case as they are', () => {
    expect(plain(M.inline('a **b** *c* `d` 2 * 3 * 4 snake_case_name'))).toEqual([
      text('a '), { t: 'strong', c: [text('b')] }, text(' '), { t: 'em', c: [text('c')] }, text(' '), { t: 'code', v: 'd' }, text(' 2 * 3 * 4 snake_case_name'),
    ]);
  });
  it('keeps a Windows path as written', () => {
    expect(plain(M.inline('D:\\work\\tree\\_x and C:\\.state'))).toEqual([text('D:\\work\\tree\\_x and C:\\.state')]);
  });
  it('keeps an unclosed code mark and an unclosed bold as text', () => {
    expect(plain(M.inline('a `b'))).toEqual([text('a `b')]);
    expect(plain(M.inline('a **b'))).toEqual([text('a **b')]);
  });
  it('makes links of http and https addresses only, and drops the sentence mark after a bare address', () => {
    expect(plain(M.inline('see [doc](https://x.test/a?b=1) and https://y.test/p.'))).toEqual([
      text('see '), { t: 'link', href: 'https://x.test/a?b=1', c: [text('doc')] }, text(' and '), { t: 'link', href: 'https://y.test/p', c: [text('https://y.test/p')] }, text('.'),
    ]);
    for (const bad of ['[x](javascript:alert(1))', '[x](data:text/html,1)', '[x](//evil.test)', '[x](ftp://a.test)', '[x](vbscript:1)', '[x]( javascript:alert(1) )']) {
      expect(JSON.stringify(M.inline(bad))).not.toContain('"link"');
    }
  });
  it('stops a bare address before the non-ASCII text that follows it, and keeps a balanced bracket in it', () => {
    expect(plain(M.inline('http://host.test:8790/x\u00e9t\u00e9 open'))[0]).toEqual({ t: 'link', href: 'http://host.test:8790/x', c: [text('http://host.test:8790/x')] });
    expect(plain(M.inline('(https://a.test/f_(1))'))[1].href).toBe('https://a.test/f_(1)');
    expect(plain(M.inline('(https://a.test/f)'))[1].href).toBe('https://a.test/f');
  });
  it('links a task number to its page', () => {
    expect(plain(M.inline('after #1995 (#12), not C#3 or #1995x'))).toEqual([text('after '), { t: 'taskref', id: '1995' }, text(' ('), { t: 'taskref', id: '12' }, text('), not C#3 or #1995x')]);
  });
});

describe('ordinary text that looks like marks', () => {
  it('leaves underscores inside Korean words and identifiers alone', () => {
    expect(plain(M.inline('\ud55c\uae00_\ubcc0\uc218_\uc774\ub984 test and snake_case_name'))).toEqual([text('\ud55c\uae00_\ubcc0\uc218_\uc774\ub984 test and snake_case_name')]);
  });
  it('does not read *args, **kwargs as emphasis', () => {
    expect(JSON.stringify(M.inline('def f(*args, **kwargs):'))).not.toContain('"em"');
    expect(plain(M.inline('*a **b** c*'))[0]).toEqual({ t: 'em', c: [text('a '), { t: 'strong', c: [text('b')] }, text(' c')] });
  });
  it('takes an address with a bracket inside it whole, in a link and bare', () => {
    expect(plain(M.inline('[w](https://en.example.test/wiki/Foo_(bar)) tail'))).toEqual([{ t: 'link', href: 'https://en.example.test/wiki/Foo_(bar)', c: [text('w')] }, text(' tail')]);
  });
  it('does not make a task link of a colour', () => {
    expect(JSON.stringify(M.inline('color #123456 and #abcdef'))).not.toContain('taskref');
  });
});

describe('hostile size', () => {
  // Each of these took seconds at the size limit before the scans were bounded (a quadratic scan). The check is a growth ratio, not a time: the same shape is parsed at a quarter of the
  // size limit and at the limit, the best of several runs each. A linear parser takes about four times as long, a quadratic one sixteen times; a loaded machine slows both measures together,
  // so the verdict does not move with the load. A floor on the small measure keeps timer noise on a very fast parse from reading as growth.
  const shapes: Array<[string, (k: number) => string]> = [
    ['stars after spaces', (k) => '*a '.repeat(k)],
    ['underscores after spaces', (k) => '_x '.repeat(k)],
    ['a log with globs', (k) => 'ls *.ts '.repeat(k)],
    ['a heading with a long run of spaces', (k) => '# a' + ' '.repeat(k - 4) + 'b'],
    ['an address that ends in many brackets', (k) => 'http://a.test/' + ')'.repeat(k)],
    ['open square brackets', (k) => '['.repeat(k)],
    ['open code marks of growing length', (k) => Array.from({ length: k }, (_, i) => '`'.repeat(i + 1) + 'x').join(' ')],
    ['a table row with a long run of spaces', (k) => '|' + ' '.repeat(k) + 'x\n|' + ' '.repeat(Math.floor((4 * k) / 5)) + 'y'],
    ['many bullets', (k) => '- a\n'.repeat(k)],
    ['many quotes', (k) => '> a\n'.repeat(k)],
  ];
  // The size of each shape at the limit is the original fixed size of this test: `k` is the count at a quarter of it.
  // The marks of growing length make a text whose size grows with the square of the count, so that shape is measured at 200 and 400 marks (a size ratio of four) with a factor of 2.
  const counts: number[] = [8333, 8333, 3125, 25000, 7500, 25000, 200, 12500, 5000, 5000];
  const factor: number[] = [4, 4, 4, 4, 4, 4, 2, 4, 4, 4];
  const best = (input: string): number => {
    let min = Infinity;
    for (let r = 0; r < 5; r++) {
      const t0 = performance.now();
      M.parse(input);
      min = Math.min(min, performance.now() - t0);
    }
    return min;
  };
  const FLOOR_MS = 5;
  const MAX_RATIO = 8;
  shapes.forEach(([name, make], n) => {
    it(name + ' grows linearly with its size (a quarter of the limit against the limit)', () => {
      const k = counts[n]!;
      M.parse(make(k)); // warm up
      const small = best(make(k));
      const big = best(make(factor[n]! * k));
      expect(big / Math.max(small, FLOOR_MS)).toBeLessThanOrEqual(MAX_RATIO);
    });
  });
});

describe('blocks', () => {
  it('reads headings, a quote and a rule', () => {
    const t = parse('# Title\n> quoted\n> more\n\n---\n### Small ##');
    expect(t.map((b: any) => b.t)).toEqual(['h', 'quote', 'hr', 'h']);
    expect(t[0]).toMatchObject({ level: 1, c: [text('Title')] });
    expect(t[1].c[0].c).toEqual([text('quoted'), { t: 'br' }, text('more')]);
    expect(t[3]).toMatchObject({ level: 3, c: [text('Small')] });
  });
  it('keeps the body of a code fence exactly, and an open fence runs to the end', () => {
    expect(parse('before\n```js\nvar a = **1**;\n  - not a list\n```\nafter')).toEqual([
      { t: 'p', c: [text('before')] }, { t: 'pre', lang: 'js', v: 'var a = **1**;\n  - not a list' }, { t: 'p', c: [text('after')] },
    ]);
    expect(parse('```\nopen\nstill')).toEqual([{ t: 'pre', lang: '', v: 'open\nstill' }]);
  });
  it('reads a table with its alignment, pads short rows and needs a separator row', () => {
    const t = parse('| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 |\n| **x** | y | z |\n\nafter');
    expect(t[0].t).toBe('table');
    expect(t[0].align).toEqual(['left', 'center', 'right']);
    expect(t[0].head.map((c: any) => c[0].v)).toEqual(['a', 'b', 'c']);
    expect(t[0].rows[0].map((c: any) => c.length)).toEqual([1, 1, 0]);
    expect(t[0].rows[1][0]).toEqual([{ t: 'strong', c: [text('x')] }]);
    expect(t[1].t).toBe('p');
    expect(parse('a | b\nc | d')[0].t).toBe('p');
  });
  it('cuts an over-long text', () => {
    const t = parse('x'.repeat(100001));
    expect(t[0].c[0].v.length).toBe(100000);
    expect(t[1]).toEqual({ t: 'p', c: [text('...')] });
  });
  it('does not run away on deep quotes or many marks', () => {
    expect(() => parse('> '.repeat(500) + 'x')).not.toThrow();
    expect(() => parse('*'.repeat(5000) + ' ' + '_'.repeat(5000))).not.toThrow();
    expect(() => parse('['.repeat(3000))).not.toThrow();
  });
});

describe('elements', () => {
  it('builds elements for a mixed text', () => {
    const h = html('Done:\n- **one** `x`\n- two\n\n| k | v |\n|---|---|\n| a | b |');
    expect(h).toContain('<p class="md-p">Done:</p>');
    expect(h).toContain('<ul class="md-list"><li><strong>one</strong> <code class="md-code">x</code></li><li>two</li></ul>');
    expect(h).toContain('<table class="md-table"><thead><tr><th>k</th><th>v</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>');
  });
  it('puts a break element at each line break', () => {
    expect(html('a\nb')).toBe('<p class="md-p">a<br>b</p>');
  });
  it('never makes markup of text: tags, handlers and bad addresses stay text', () => {
    const h = html('<img src=x onerror=alert(1)> <script>alert(1)</script>\n[x](javascript:alert(1)) <a href="https://a.test">y</a>\n```\n<b>raw</b>\n```\n| <i>h</i> |\n|---|\n| <u>c</u> |');
    const d = new JSDOM(h).window.document;
    expect(d.querySelector('img,script,b,i,u')).toBeNull();
    // the written tag is text; the address inside it is the one safe link
    expect([...d.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://a.test']);
    expect(h).toContain('&lt;a href="');
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(h).toContain('&lt;b&gt;raw&lt;/b&gt;');
  });
  it('opens an outside link in a new tab without the opener, and a task link in place', () => {
    const d = new JSDOM(html('[a](https://x.test/p) #7')).window.document;
    const [out, task] = [...d.querySelectorAll('a')];
    expect(out!.getAttribute('href')).toBe('https://x.test/p');
    expect(out!.getAttribute('target')).toBe('_blank');
    expect(out!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(task!.getAttribute('href')).toBe('#/item/7');
    expect(task!.getAttribute('target')).toBeNull();
  });
});

describe('heading levels (2188)', () => {
  it('gives each heading level its own class so the document has a visible hierarchy', () => {
    const h = html('# one\n\n## two\n\n### three\n\n#### four');
    expect(h).toContain('<h2 class="md-h md-h1">one</h2>');
    expect(h).toContain('<h3 class="md-h md-h2">two</h3>');
    expect(h).toContain('<h4 class="md-h md-h3">three</h4>');
    expect(h).toContain('<h5 class="md-h md-h4">four</h5>');
  });
});

// @ts-expect-error jsdom ships no types and this repository adds none for a test-only tool
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { linkKind, withFrameLinks } from '../src/frame-links.js';

const links = (html: string) =>
  Array.from(new JSDOM(withFrameLinks(html)).window.document.querySelectorAll('a, area') as Iterable<{ getAttribute(name: string): string | null }>).map((a) => ({ href: a.getAttribute('href') ?? a.getAttribute('xlink:href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') }));
const one = (html: string) => links(html)[0]!;
const REL = 'noopener noreferrer';

describe('the links of a report in its frame', () => {
  it('opens an address on the web in a new tab, whatever target the report names', () => {
    for (const tag of ['<a href="https://x.test/a?b=1&c=2">x</a>', "<A HREF='https://x.test/a?b=1&c=2' TARGET=_top rel=opener>x</A>", '<a class=k target="_self" href=https://x.test/a?b=1&c=2>x</a>', '<map><area href="https://x.test/a?b=1&amp;c=2"></map>', '<a\n  title="1 > 0"\n  href = "https://x.test/a?b=1&c=2">x</a>'])
      expect(one(tag), tag).toEqual({ href: 'https://x.test/a?b=1&c=2', target: '_blank', rel: REL });
    expect(one('<a href="mailto:team">m</a>').href).toBe('mailto:team');
    expect(one('<svg><a xlink:href="https://x.test/"><text>t</text></a></svg>')).toEqual({ href: 'https://x.test/', target: '_blank', rel: REL });
  });

  it('opens a route of this page in a new tab, written short or in full', () => {
    expect(one('<a href="#/doc/2281/ab%20c">r</a>')).toEqual({ href: '/#/doc/2281/ab%20c', target: '_blank', rel: REL });
    expect(one("<a href=' #/item/\"1'>r</a>").href).toBe('/#/item/"1');
    for (const h of ['&#32;#/item/1', '&#x20;&#35;/item/1', '&Tab;#/item/1', '&#1;#/it&NewLine;em/1 ']) expect(one(`<a href="${h}">r</a>`).href, h).toBe('/#/item/1');
    expect(one('<a href="#/item/1?a=1&amp;b=&lt;">r</a>').href).toBe('/#/item/1?a=1&b=<');
    expect(one('<a href=#/decision/01M>r</a>').href).toBe('/#/decision/01M');
    expect(one('<a href="/#/item/1">r</a>')).toMatchObject({ href: '/#/item/1', target: '_blank' });
    expect(one('<a href="http://host.test:8794/#/item/1">r</a>')).toMatchObject({ href: 'http://host.test:8794/#/item/1', target: '_blank' });
  });

  it('keeps a jump inside the report in the frame', () => {
    for (const h of ['#s1', '#', '#a/b', '&#35;s1']) expect(one(`<a href="${h}" target="_blank">j</a>`), h).toMatchObject({ target: '_self' });
    expect(one('<a href="#s1">j</a>').href).toBe('#s1');
  });

  it('takes away an address that is a script, embedded data or a file beside the report', () => {
    for (const h of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java&#10;script:alert(1)', 'java&Tab;script&colon;alert(1)', '&#x6a;avascript:alert(1)', '&#1;javascript:alert(1)', 'data:text/html,<b>x', 'vbscript:x', 'blob:https://x.test/1', 'file:///srv/a.html', 'task.html', '/p4?source=history', '', '&unknown;https://x.test'])
      expect(one(`<a href="${h}">x</a>`), h).toMatchObject({ href: null });
    const svg = one('<svg><a href="https://x.test/" xlink:href="javascript:alert(1)">x</a></svg>');
    expect(svg.href).toBe('https://x.test/');
    expect(withFrameLinks('<svg><a href="https://x.test/" xlink:href="javascript:alert(1)">x</a></svg>')).not.toContain('javascript');
    expect(linkKind('//x.test/a').kind).toBe('web');
    // a second attribute of one name must not take the place of the one taken away
    expect(withFrameLinks('<a href="task.html" href="javascript:alert(1)">x</a>')).not.toContain('href');
  });

  it('leaves no link the target or the opener that the report wrote, wherever a browser finds one', () => {
    const bad = '<a target="_blank" rel="opener" href="https://x.test/">x</a>';
    for (const before of ['', '<!-- a --!>', '<!-->', '<!--->', '<!-- a -- > -->', '<!-- a <!-- b -->', '<style>a</style >', '<svg><style/><title>t</title></svg>', '<svg><style>', '<svg/>', '<svg><![CDATA[ > ]]></svg>', '<![CDATA[ > ', '<script>"</scripty>"</script>', '<script><!--<script></script>--></script>', '<noscript>', '<table><tr>', '<select>', '<select><option>', '<template>', '<svg><foreignObject>', '<math><mtext>', '<b><p></b>', '<a href="#x">', '<p title="a>b" =x>', '<?x >', '</ >', '<title>&lt;/title></title>', '<frameset></frameset><noframes></noframes>']) {
      const out = withFrameLinks(before + bad);
      expect(out, before).not.toMatch(/rel="opener"/);
      expect(out.endsWith('<a href="https://x.test/" target="_blank" rel="noopener noreferrer">x</a>'), before).toBe(true);
    }
  });

  it('gives a link without an address the same target and rel, since an svg animation can give it an address', () => {
    expect(withFrameLinks('<svg><a target="_blank" rel="opener"><set attributeName="href" to="https://x.test/"/></a></svg>')).toBe('<base target="_blank"><svg><a target="_blank" rel="noopener noreferrer"><set attributeName="href" to="https://x.test/"/></a></svg>');
  });

  it('changes nothing but links: text that only looks like one stays, and so does every other byte', () => {
    const same = [
      '<style>/* <a href="task.html"> */</style>', '<script>var s = \'<a href="\' + x + \'">\';</script>', '<textarea><a href="task.html"></textarea>', '<!-- <a href="task.html"> -->', '<p title=\'<a href="task.html">\'>x</p>', '<p>1 < 2 <> </ > <?x <b></p>', '<svg><set attributeName="fill" to="red"/></svg>', '<svg><style><![CDATA[ <a href="task.html"> ]]></style></svg>', '<p title="never closed <a href=x>', '<!-- never closed <a href="x">', '<title><a href="x">', '<P CLASS=k>&nbsp;\uD55C\u{1F600}\r\n\r\n</p >',
    ];
    for (const s of same) {
      expect(withFrameLinks(s), s).toBe(`<base target="_blank">${s}`);
      const link = '<a href="https://x.test/" target="_blank" rel="noopener noreferrer">';
      // the places of the edits are right after wide characters and both kinds of line ends
      expect(withFrameLinks(`\uFEFF<!doctype html>\r\n<p>\uD55C\u{1F600}\r\n${link}x</a>\r\n${s}`), s).toBe(`\uFEFF<!doctype html><base target="_blank">\r\n<p>\uD55C\u{1F600}\r\n${link}x</a>\r\n${s}`);
    }
    expect(withFrameLinks('<svg><a CLASS=k data-x=\'"&amp;\' href="https://x.test/"/><g/></svg>')).toBe('<base target="_blank"><svg><a class="k" data-x="&quot;&amp;" href="https://x.test/" target="_blank" rel="noopener noreferrer"/><g/></svg>');
  });

  it('puts the base inside the head of the report, or after its html tag or doctype, so the document keeps its mode, its language and its head', () => {
    const doc = new JSDOM(withFrameLinks('<!-- c -->\n<!DOCTYPE html>\n<html lang="ko"><head class="h"><meta charset="utf-8"><title>T</title><style>p{}</style></head><body class="b"><p>x</p></body></html>')).window.document;
    expect(doc.compatMode).toBe('CSS1Compat');
    expect(doc.documentElement.lang).toBe('ko');
    expect(doc.title).toBe('T');
    expect(doc.head.className).toBe('h');
    expect(withFrameLinks('<!doctype html><html lang=ko><body>x')).toBe('<!doctype html><html lang=ko><base target="_blank"><body>x');
    expect(doc.head.querySelectorAll('base[target=_blank], style, meta')).toHaveLength(3);
    expect(doc.body.className).toBe('b');
    expect(withFrameLinks('\uFEFF<!doctype html><p>x')).toBe('\uFEFF<!doctype html><base target="_blank"><p>x');
  });

  it('reads a large report in time that grows with its length, and does not show one that is built to take endless time', () => {
    for (const piece of ['<a href="', '<!--', '<svg><![CDATA[', '<style>', '<a ', '<!-- -->', '</', "<a b='", '<a href=x></a>', '<p>x', '\0', ' ']) {
      const t = Date.now();
      expect(withFrameLinks(piece.repeat(Math.ceil(1_000_000 / piece.length))), piece).not.toContain('cannot be shown');
      expect(Date.now() - t, piece).toBeLessThan(4_000);
    }
    const t = Date.now();
    expect(linkKind(`#s${' '.repeat(2_000_000)}x`).kind).toBe('section');
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(withFrameLinks('<div>'.repeat(500) + '<a href="#s">x</a>')).toContain('target="_self"');
    expect(withFrameLinks('<div>'.repeat(200_000))).toContain('cannot be shown');
  });
});

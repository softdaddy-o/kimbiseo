import { describe, expect, it } from 'vitest';
import { reportTitleOf } from '@kimbiseo/reports';

describe('reportTitleOf', () => {
  it('keeps the markdown and text rules', () => {
    expect(reportTitleOf('\n# The design\n\nbody', 'design.md')).toBe('The design');
    expect(reportTitleOf('plain first line\nsecond', 'notes.txt')).toBe('plain first line');
    expect(reportTitleOf('   \n', 'empty.md')).toBe('empty.md');
  });

  it('never takes the css or script of an html report as its title', () => {
    const html = '<style>body{font:15px/1.5 sans-serif;max-width:1100px}.g{display:grid}</style>\n<h1>Texture decisions</h1>\n<p>text</p>';
    expect(reportTitleOf(html, 'cmp.html')).toBe('Texture decisions');
    const script = '<script>var a = 1;</script>\n<p>First paragraph</p>';
    expect(reportTitleOf(script, 'a.htm')).toBe('First paragraph');
  });

  it('prefers the title element, then the first heading, then the first line', () => {
    expect(reportTitleOf('<html><head><title>Doc &amp; more</title><style>x{}</style></head><body><h2>Other</h2></body></html>', 'd.html')).toBe('Doc & more');
    expect(reportTitleOf('<html><head><style>x{}</style></head><body><h2>Other <b>head</b></h2></body></html>', 'd.html')).toBe('Other head');
    expect(reportTitleOf('<!-- note -->\n<div>\n  Only line\n</div>', 'd.html')).toBe('Only line');
  });

  it('falls back to the file name when an html report has no text', () => {
    expect(reportTitleOf('<style>a{}</style><img src="data:image/png;base64,AAAA">', 'img.html')).toBe('img.html');
  });

  it('cuts a long title at 120 characters', () => {
    expect(reportTitleOf(`<h1>${'x'.repeat(300)}</h1>`, 'l.html')).toHaveLength(120);
  });
});

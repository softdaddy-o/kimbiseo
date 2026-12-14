import { describe, expect, it } from 'vitest';
import { DocSchema, textOf, xmlOf } from '../src/doc.js';

const doc = {
  schema: 'kim.doc/1' as const,
  view: 'sessions', args: {}, cli: 'kim sessions', partial: false,
  title: { en: 'Sessions' }, partial: false, warnings: [],
  body: [{
    t: 'section' as const, key: 'active', title: { en: 'Active ({n})', vals: { n: 1 } },
    body: [{
      t: 'row' as const, key: 'run-1', ref: { t: 'ref' as const, view: 'show', args: { id: '1' }, text: '#1' },
      title: 'worker', meta: [{ t: 'time' as const, at: '2030-01-01T00:00:00.000Z' }], side: { en: 'running' },
    }],
  }],
};

describe('kim.doc/1', () => {
  it('validates and serializes one model as text and deterministic XML', () => {
    const parsed = DocSchema.parse(doc);
    expect(textOf(parsed)).toContain('Active (1)');
    expect(textOf(parsed)).toContain('#1 worker - 2030-01-01T00:00:00.000Z');
    expect(textOf(parsed)).toContain('Sessions');
    expect(xmlOf(parsed)).toContain('<section key="active">');
    expect(xmlOf(parsed)).toContain('<time at="2030-01-01T00:00:00.000Z"/>');
  });

  it('rejects non-http links', () => {
    expect(() => DocSchema.parse({ ...doc, body: [{ t: 'text', text: { en: 'x' } }, { t: 'row', key: 'r', title: 'x', meta: [], link: { t: 'link', href: 'javascript:alert(1)', text: 'x' } }] })).toThrow();
  });

  it('keeps document metadata and serializes JSON arguments deterministically', () => {
    const a = DocSchema.parse({ ...doc, partial: true, warnings: [{ t: 'warning', level: 'warn', text: { en: 'check' } }], body: [{ t: 'action', action: 'x', args: { z: 1, a: 'two' }, label: { en: 'Run' } }] });
    const b = DocSchema.parse({ ...doc, partial: true, warnings: [{ t: 'warning', level: 'warn', text: { en: 'check' } }], body: [{ t: 'action', action: 'x', args: { a: 'two', z: 1 }, label: { en: 'Run' } }] });
    expect(textOf(a)).toContain('partial: true');
    expect(textOf(a)).toContain('warning: check');
    expect(xmlOf(a)).toBe(xmlOf(b));
    expect(xmlOf(a)).toContain('args="{&quot;a&quot;:&quot;two&quot;,&quot;z&quot;:1}"');
  });

  it('renders empty sections and lists without duplicating empty labels', () => {
    const parsed = DocSchema.parse({ ...doc, body: [
      { t: 'section', key: 'empty-section', title: { en: 'Empty' }, empty: { en: 'Nothing here' }, body: [] },
      { t: 'list', key: 'empty-list', label: { en: 'Items' }, total: 0, rows: [] },
    ] });
    expect(textOf(parsed)).toContain('Nothing here');
    expect(textOf(parsed).match(/Items/g)).toHaveLength(1);
    expect(textOf(parsed)).toContain('Items: none');
  });
});

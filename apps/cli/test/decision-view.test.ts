import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { webBaseOf, DECISION_HINTS, decisionLine, decisionLink, decisionRefusedText, renderDecision } from '../src/decision-view.js';

// `kim decision` text forms (decision-requests.md 6): pure.

const meta = { v: 1, by: 'session:abc', state: 'open', question: 'Which?', context: 'c', options: [{ id: 'A', label: 'Keep', pros: ['p'], cons: [] }, { id: 'B', label: 'Change', pros: [], cons: ['c'] }], recommend: 'B', recommendWhy: 'w', reversible: false, chosen: null, note: null, decidedBy: null, decidedAt: null, closedAt: null };
const row = (m: unknown) => ({ id: 'd1', taskId: '7', meta: m, registeredAt: '2030-01-02T03:04:05.000Z' });

describe('decision text forms', () => {
  it('builds the link from the base when known and never guesses an address', () => {
    expect(decisionLink('d1', undefined)).toBe('#/decision/d1');
    expect(decisionLink('d1', 'http://host:1/')).toBe('http://host:1/#/decision/d1');
  });

  it('reads the web base from notify.json and is undefined when it is missing, empty or unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-wb-'));
    expect(webBaseOf(dir)).toBeUndefined();
    writeFileSync(join(dir, 'notify.json'), JSON.stringify({ webBase: ' http://h:1 ' }));
    expect(webBaseOf(dir)).toBe('http://h:1');
    writeFileSync(join(dir, 'notify.json'), JSON.stringify({ webBase: '' }));
    expect(webBaseOf(dir)).toBeUndefined();
    writeFileSync(join(dir, 'notify.json'), '{not json');
    expect(webBaseOf(dir)).toBeUndefined();
  });

  it('renders an open decision with the options, the recommendation mark and the way to decide', () => {
    const out = renderDecision(row(meta), 'http://host:1');
    expect(out).toContain('  B* Change');
    expect(out).toContain('      + p');
    expect(out).toContain('reversible: no');
    expect(out).toContain('link: http://host:1/#/decision/d1');
    expect(decisionLine(row(meta))).toContain('open  Which?  by session:abc  task #7');
  });

  it('shows a decided one with the choice and an unreadable one as such, and every refusal of the handlers has a next step', () => {
    expect(renderDecision(row({ ...meta, state: 'decided', chosen: 'A', decidedBy: 'user', decidedAt: 'T', note: 'ok' }))).toContain('decided: A by user at T: ok');
    expect(decisionLine(row({ x: 1 }))).toContain('unreadable');
    expect(renderDecision(row({ x: 1 }))).toEqual(['d1  (unreadable decision)']);
    for (const r of ['identity-required', 'caller-not-allowed', 'evidence-invalid:decision', 'decision-too-large', 'no-such-task', 'task-closed', 'open-decision-exists', 'too-many-open', 'not-owner', 'unknown', 'unreadable', 'not-open', 'answer-shape', 'no-recommendation', 'invalid-choice']) expect(DECISION_HINTS[r], r).toBeTruthy();
    expect(decisionRefusedText('not-open')).toContain('refused: not-open (');
  });
});

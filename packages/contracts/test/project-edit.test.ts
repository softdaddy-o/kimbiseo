import { describe, expect, it } from 'vitest';
import { applyGoalChange, applyMilestoneText, checkTitle, editableOfProject } from '../src/index.js';

describe('applyGoalChange', () => {
  it('changes only the three keys, keeps the rest, and refuses values that break the table', () => {
    const g = { text: 'goal', track: 'team', order: 3 };
    expect(applyGoalChange(g, { group: 'G', addTags: ['a', 'a', 'b'], rank: 1 })).toEqual({ goal: { text: 'goal', track: 'team', order: 1, group: 'G', tags: ['a', 'b'] } });
    expect(applyGoalChange({ ...g, group: 'G', tags: ['a', 'b'] }, { group: null, removeTags: ['a', 'b'], rank: null })).toEqual({ goal: { text: 'goal', track: 'team' } });
    expect(applyGoalChange(g, { group: '  ' })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: 'x'.repeat(41) })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: ['x'.repeat(31)] })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).toHaveProperty('error');
    expect(applyGoalChange(g, { rank: 1.5 })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: '-' })).toHaveProperty('error');
    expect(applyGoalChange(g, { addTags: [' - '] })).toHaveProperty('error');
    expect(applyGoalChange(g, { group: ' Work ' })).toEqual({ goal: { ...g, group: 'Work' } });
    expect(applyGoalChange({ ...g, tags: ['x'] }, { addTags: ['x'], removeTags: [' x '] })).toEqual({ goal: g });
    expect(g).toEqual({ text: 'goal', track: 'team', order: 3 });
  });
});

describe('text edits (web-edit.md)', () => {
  it('a project text is written and an empty text removes the key', () => {
    expect(applyGoalChange({ text: 'a', order: 1 }, { text: 'b\nc' })).toEqual({ goal: { text: 'b\nc', order: 1 } });
    expect(applyGoalChange({ text: 'a', order: 1 }, { text: '' })).toEqual({ goal: { order: 1 } });
    expect(applyGoalChange({}, { text: 'x'.repeat(8001) })).toHaveProperty('error');
    expect(applyGoalChange({}, { text: 'bad\u0001' })).toHaveProperty('error');
  });
  it('a title is one line of 1 to 200 characters after trimming', () => {
    expect(checkTitle('  A name ')).toEqual({ ok: true, title: 'A name' });
    expect(checkTitle('   ')).toHaveProperty('ok', false);
    expect(checkTitle('a\nb')).toHaveProperty('ok', false);
    expect(checkTitle('x'.repeat(201))).toHaveProperty('ok', false);
  });
  it('milestone text keys: only the given ones change, an empty text other than the title becomes null', () => {
    const g = { title: 'T', goal: 'g', deliverable: 'd', success: 's', legacyId: 'L' };
    expect(applyMilestoneText(g, { title: ' New ', deliverable: '' })).toEqual({ goal: { ...g, title: 'New', deliverable: null } });
    expect(applyMilestoneText(g, { title: '' })).toHaveProperty('error');
    expect(g.title).toBe('T');
  });
  it('the values a page compares with', () => {
    expect(editableOfProject({ title: 'P', goal: { text: 't', group: 'G', order: 2 } })).toEqual({ title: 'P', text: 't', group: 'G', rank: 2 });
    expect(editableOfProject({ title: 'P', goal: null })).toEqual({ title: 'P', text: '', group: null, rank: null });
  });
});

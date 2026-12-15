import { describe, expect, it } from 'vitest';
import { ASSIGNEES_MAX, actorMatches, assigneesFlaw, assigneesOfExecutor, autonomousOf, cacheOf, effectiveAssignees, parseActor, servedActors } from '../src/index.js';

describe('actor references and the assignee set (assignee-model.md 1)', () => {
  it('splits at the first colon, so an id may hold colons and any script', () => {
    expect(parseActor('person:田中')).toEqual({ kind: 'person', id: '田中', classForm: false });
    expect(parseActor('session:a:b')).toEqual({ kind: 'session', id: 'a:b', classForm: false });
    expect(parseActor('person:*').classForm).toBe(true);
  });

  it('a class form matches every actor of its kind; any other entry matches only itself', () => {
    expect(actorMatches('person:*', 'person:alice')).toBe(true);
    expect(actorMatches('person:*', 'session:alice')).toBe(false);
    expect(actorMatches('person:alice', 'person:bob')).toBe(false);
    expect(actorMatches('person:alice', 'person:alice')).toBe(true);
  });

  it('I14: a set is valid or has one named flaw', () => {
    expect(assigneesFlaw(['kimbiseo:auto'])).toBeNull();
    expect(assigneesFlaw(['session:*', 'llm:*', 'person:*'])).toBeNull();
    expect(assigneesFlaw(['person:alice', 'person:bob'])).toBeNull();
    expect(assigneesFlaw([])).toBe('empty');
    expect(assigneesFlaw(['kimbiseo:auto', 'person:alice'])).toBe('autonomous-exclusive');
    expect(assigneesFlaw(['kimbiseo:*'])).toBe('class-on-autonomous');
    expect(assigneesFlaw(['robot:r2'])).toBe('unknown-actor-kind');
    expect(assigneesFlaw(['person:alice', 'person:alice'])).toBe('duplicate');
    expect(assigneesFlaw(['nocolon'])).toBe('bad-reference');
    expect(assigneesFlaw(Array.from({ length: ASSIGNEES_MAX + 1 }, (_, i) => `person:p${i}`))).toBe('too-many');
  });

  it('the effective set is the task value, else the project value, else kimbiseo:auto; autonomousOf is the one predicate readers need', () => {
    expect(effectiveAssignees({ assignees: null }, null)).toEqual(['kimbiseo:auto']);
    expect(effectiveAssignees({ assignees: null }, { settings: { assignees: ['person:alice'] } })).toEqual(['person:alice']);
    expect(effectiveAssignees({ assignees: ['session:*'] }, { settings: { assignees: ['person:alice'] } })).toEqual(['session:*']);
    expect(autonomousOf({ assignees: null }, null)).toBe('kimbiseo:auto');
    expect(autonomousOf({ assignees: ['kimbiseo:claude'] }, null)).toBe('kimbiseo:claude');
    expect(autonomousOf({ assignees: ['person:alice'] }, null)).toBeNull();
    expect(autonomousOf({ assignees: null }, { settings: { assignees: ['session:*'] } })).toBeNull();
  });

  it('the old executor value and the set map both ways; the cache of a named set is external', () => {
    expect(assigneesOfExecutor('kim')).toEqual(['kimbiseo:auto']);
    expect(assigneesOfExecutor('external')).toEqual(['session:*', 'llm:*', 'person:*']);
    expect(assigneesOfExecutor('session')).toEqual(['session:*', 'llm:*', 'person:*']);
    expect(assigneesOfExecutor(null)).toBeNull();
    expect(cacheOf(['kimbiseo:auto'])).toBe('kim');
    expect(cacheOf(['person:alice'])).toBe('external');
    expect(cacheOf(null)).toBeNull();
  });

  it('a dispatcher serves auto and one pin per configured profile', () => {
    expect(servedActors(['claude', 'codex'])).toEqual(['kimbiseo:auto', 'kimbiseo:claude', 'kimbiseo:codex']);
  });
});

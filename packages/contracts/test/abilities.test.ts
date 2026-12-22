import { describe, expect, it } from 'vitest';
import { abilitiesMissing, abilitiesOf, narrowestCovering, profileAbilities, readCapabilityClaim } from '@kimbiseo/contracts';

// Abilities (abilities.md): what a profile gives, what a task needs, which profile serves, and how a worker says a tool is missing.

const readOnly = { context: { tools: ['Read', 'Grep', 'Glob'] } };
const shell = { context: { tools: ['Read', 'Grep', 'Glob', 'Bash'] } };
const guarded = {
  context: { tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] },
  guards: { allowTools: ['Read', 'Grep', 'Bash', 'Bash(git add:*)'], denyCommands: ['Bash(p4:*)', 'Bash(rm:*)'] },
};

describe('profileAbilities', () => {
  it('a read-only tool list gives read and nothing else (the profile the three stalled tasks ran on)', () => {
    expect(profileAbilities(readOnly)).toEqual(['read']);
  });
  it('the shell brings the programs that run through it, unless a guard denies the program', () => {
    expect(profileAbilities(shell)).toEqual(['read', 'shell', 'kim', 'jk', 'p4']);
    expect(profileAbilities(guarded)).toEqual(['read', 'edit', 'shell', 'kim', 'jk']);
  });
  it('an allow list that names the shell only through patterns gives the programs it names', () => {
    const patterns = { context: { tools: ['Bash'] }, guards: { allowTools: ['Bash(kim:*)', 'Bash(git status:*)'] } };
    expect(profileAbilities(patterns)).toEqual(['shell', 'kim']);
  });
  it('no tool list means every tool of the provider; an empty list means none', () => {
    expect(profileAbilities({})).toEqual(['read', 'edit', 'shell', 'kim', 'jk', 'p4']);
    expect(profileAbilities({ context: { tools: [] } })).toEqual([]);
  });
});

describe('what a task needs', () => {
  it('reads the list from the body and ignores anything else (fail-open: nothing asked)', () => {
    expect(abilitiesOf({ abilities: ['kim', 'shell', 'nope', 'shell'] })).toEqual(['shell', 'kim']);
    expect(abilitiesOf({ abilities: 'shell' })).toEqual([]);
    expect(abilitiesOf(null)).toEqual([]);
  });
  it('asking for a program asks for the shell with it', () => {
    expect(abilitiesMissing(['read'], ['jk'])).toEqual(['shell', 'jk']);
    expect(abilitiesMissing(['read', 'shell', 'jk'], ['jk'])).toEqual([]);
  });
  it('picks the narrowest profile that covers the need, then the first name', () => {
    const c = [
      { name: 'b-wide', abilities: ['read', 'edit', 'shell', 'kim'] as const },
      { name: 'a-narrow', abilities: ['read', 'shell', 'kim'] as const },
      { name: 'c-read', abilities: ['read'] as const },
    ];
    expect(narrowestCovering(c, ['kim'])?.name).toBe('a-narrow');
    expect(narrowestCovering(c, ['edit'])?.name).toBe('b-wide');
    expect(narrowestCovering(c, ['p4'])).toBeNull();
  });
});

describe('readCapabilityClaim', () => {
  const claim = '{"outcome":"capability","capability":{"missing":["shell","jk"],"note":"cannot run jk"}}';
  it('reads a claim that is the whole answer, bare or in one fenced block, or the structured output', () => {
    expect(readCapabilityClaim(claim)).toMatchObject({ kind: 'claim', claim: { missing: ['shell', 'jk'], note: 'cannot run jk' } });
    expect(readCapabilityClaim('```json\n' + claim + '\n```')).toMatchObject({ kind: 'claim' });
    expect(readCapabilityClaim('prose', JSON.parse(claim))).toMatchObject({ kind: 'claim' });
  });
  it('an answer that only quotes the example is a result; a claim that does not fit is malformed, never a result', () => {
    expect(readCapabilityClaim(`I could not do it. Example: ${claim}`)).toEqual({ kind: 'none' });
    expect(readCapabilityClaim('{"outcome":"capability","capability":{"missing":[]}}')).toMatchObject({ kind: 'malformed' });
    expect(readCapabilityClaim('{"outcome":"capability","capability":{"missing":["telepathy"]}}')).toMatchObject({ kind: 'malformed' });
  });
});

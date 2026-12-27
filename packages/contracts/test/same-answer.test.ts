import { describe, expect, it } from 'vitest';
import { sameAnswer } from '../src/index.js';

const SAME: Array<[string, unknown, unknown]> = [
  ['the fields in another order', { choice: 'go', text: 'and tell me' }, { text: 'and tell me', choice: 'go' }],
  ['blanks around the words', { text: '  yes, please \n' }, { text: 'yes, please' }],
  ['empty words and none', { choice: 'go', text: ' ' }, { choice: 'go' }],
  ['a field that is not given', { choice: 'go', text: undefined }, { choice: 'go' }],
  ['the values of a plan question in another order, also inside', { values: { b: { y: 1, x: [2, 3] }, a: true } }, { values: { a: true, b: { x: [2, 3], y: 1 } } }],
];
const OTHER: Array<[string, unknown, unknown]> = [
  ['another option', { choice: 'go' }, { choice: 'stop' }],
  ['the same option with other words', { choice: 'go', text: 'now' }, { choice: 'go', text: 'later' }],
  ['the same option without the words', { choice: 'go', text: 'now' }, { choice: 'go' }],
  ['the same word as an option and as words', { choice: 'go' }, { text: 'go' }],
  ['blanks inside the words', { text: 'a b' }, { text: 'a  b' }],
  ['an option that differs in blanks', { choice: 'A' }, { choice: 'A ' }],
  ['an option that differs in capital letters', { choice: 'A' }, { choice: 'a' }],
  ['a number and its text', { values: { n: 1 } }, { values: { n: '1' } }],
  ['a list in another order', { values: { l: [1, 2] } }, { values: { l: [2, 1] } }],
  ['a list and an object', { values: [] }, { values: {} }],
  ['blanks around a value', { values: { text: 'x ' } }, { values: { text: 'x' } }],
  ['an answer and none', { choice: 'go' }, null],
];

describe('sameAnswer: two answers compared by what they say', () => {
  const copy = new Function(`${sameAnswer.toString()}; return sameAnswer;`)() as typeof sameAnswer;
  for (const [name, fn] of [['the function', sameAnswer], ['its source text (the web page)', copy]] as const) {
    it.each(SAME)(`${name}: %s is the same answer`, (_, a, b) => {
      expect(fn(a, b)).toBe(true);
      expect(fn(b, a)).toBe(true);
    });
    it.each(OTHER)(`${name}: %s is another answer`, (_, a, b) => {
      expect(fn(a, b)).toBe(false);
      expect(fn(b, a)).toBe(false);
    });
  }
});

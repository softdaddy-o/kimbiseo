import { describe, expect, it } from 'vitest';
import { LINK_RESULT_BEGIN as B, LINK_RESULT_END as E, parseLinkResult } from '@kimbiseo/contracts';

describe('parseLinkResult', () => {
  it('reads the JSON between the last pair of whole-line markers, whatever is printed around it', () => {
    expect(parseLinkResult(`login banner\n${B}\n{"a":1}\n${E}\nbye\n`)).toEqual({ a: 1 });
    expect(parseLinkResult(`${B}\n{"a":1}\n${E}\n${B}\n{"a":2}\n${E}\n`)).toEqual({ a: 2 });
    expect(parseLinkResult(`\r\n${B}\r\n{"a":3}\r\n${E}\r\n`)).toEqual({ a: 3 });
  });

  it('takes a marker only as a whole line: marker text inside a payload string or after other text is not one', () => {
    const payload = { text: `x ${E} y\n${E} z`, other: `${B}` };
    expect(parseLinkResult(`noise ${B} {"ok":false}\n${B}\n${JSON.stringify(payload)}\n${E}\n${E} trailing\n`)).toEqual(payload);
  });

  it('is null without a complete pair, or when the payload is not JSON', () => {
    expect(parseLinkResult('')).toBeNull();
    expect(parseLinkResult(`${B}\n{"a":1}\n`)).toBeNull();
    expect(parseLinkResult(`${E}\n${B}\n`)).toBeNull();
    expect(parseLinkResult(`${B}\nnot json\n${E}\n`)).toBeNull();
  });
});

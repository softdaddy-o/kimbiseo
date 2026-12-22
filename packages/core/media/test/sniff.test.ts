import { describe, expect, it } from 'vitest';
import { safeMediaName } from '@kimbiseo/contracts';
import { checkType, sniffMime } from '@kimbiseo/media';

const bytes = (...parts: Array<string | number[]>): Uint8Array => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const mp4 = bytes([0, 0, 0, 24], 'ftypisom');
const png = bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a]);
const ebml = (doc: string) => bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x80 + doc.length], doc);

describe('the type of a clip is read from its bytes', () => {
  it('knows the allowed containers', () => {
    const cases: Array<[Uint8Array, string]> = [
      [mp4, 'video/mp4'], [ebml('webm'), 'video/webm'], [bytes('GIF89a'), 'image/gif'], [png, 'image/png'],
      [bytes([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'], [bytes('RIFF', [1, 0, 0, 0], 'WEBPVP8 '), 'image/webp'],
    ];
    for (const [head, mime] of cases) expect(sniffMime(head)).toBe(mime);
  });

  it('refuses script, archives, executables and the look-alikes of the same containers', () => {
    const refused = [
      bytes('<svg xmlns="http://www.w3.org/2000/svg">'), bytes('<!doctype html>'), bytes('PK', [3, 4]), bytes([0x1f, 0x8b, 8]), bytes('MZ', [0x90, 0]), bytes([0x7f], 'ELF'),
      bytes([0, 0, 0, 24], 'ftypheic'), bytes([0, 0, 0, 24], 'ftypavif'), bytes([0, 0, 0, 24], 'ftypqt  '), ebml('matroska'), bytes('RIFF', [1, 0, 0, 0], 'WAVE'), new Uint8Array(),
    ];
    for (const head of refused) expect(sniffMime(head)).toBeNull();
  });

  it('refuses a renamed svg or archive as bad-type and an mp4 named png as type-mismatch', () => {
    expect(checkType('a.mp4', bytes('<svg/>'))).toEqual({ ok: false, reason: 'bad-type' });
    expect(checkType('a.webm', bytes('PK', [3, 4]))).toEqual({ ok: false, reason: 'bad-type' });
    expect(checkType('a.png', mp4)).toEqual({ ok: false, reason: 'type-mismatch' });
    expect(checkType('a.MP4', mp4)).toEqual({ ok: true, mime: 'video/mp4' });
    expect(checkType('recording', mp4)).toEqual({ ok: true, mime: 'video/mp4' });
  });

  it('makes a key part of any name', () => {
    expect(safeMediaName('../../a b?.mp4')).toBe('a-b-.mp4');
    expect(safeMediaName('.hidden')).toBe('hidden');
    expect(safeMediaName('x.part-12')).toBe('x-part-12');
    expect(safeMediaName('...')).toBe('media');
    expect(safeMediaName(`${'n'.repeat(200)}.mp4`)).toBe(`${'n'.repeat(60)}.mp4`);
  });
});

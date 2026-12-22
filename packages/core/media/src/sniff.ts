// The type of a clip is read from its first bytes (media.md 2.1), never from its name.
import { MEDIA_TYPES } from '@kimbiseo/contracts';
import type { MediaMime } from '@kimbiseo/contracts';

/** How many first bytes the sniff reads at most. */
export const SNIFF_BYTES = 4096;

/** `ftyp` brands of an mp4 video. Other files use the same box (HEIC, AVIF, QuickTime, audio), so the brand is checked. */
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso8', 'iso9', 'mp41', 'mp42', 'mp71', 'avc1', 'dash', 'M4V ', 'MSNV']);

const ascii = (b: Uint8Array, from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
const starts = (b: Uint8Array, ...sig: number[]): boolean => b.length >= sig.length && sig.every((v, i) => b[i] === v);

/** The EBML header of a Matroska file names its `DocType` (element 0x4282); only `webm` is allowed. */
function isWebm(b: Uint8Array): boolean {
  if (!starts(b, 0x1a, 0x45, 0xdf, 0xa3)) return false;
  const end = Math.min(b.length, 64);
  for (let i = 4; i + 7 <= end; i++) {
    if (b[i] === 0x42 && b[i + 1] === 0x82) return b[i + 2] === 0x84 && ascii(b, i + 3, i + 7) === 'webm';
  }
  return false;
}

/** The allowed type the first bytes show, or null. */
export function sniffMime(head: Uint8Array): MediaMime | null {
  if (starts(head, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(head, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  const six = ascii(head, 0, 6);
  if (six === 'GIF87a' || six === 'GIF89a') return 'image/gif';
  if (head.length >= 12 && ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WEBP') return 'image/webp';
  if (head.length >= 12 && ascii(head, 4, 8) === 'ftyp' && MP4_BRANDS.has(ascii(head, 8, 12))) return 'video/mp4';
  if (isWebm(head)) return 'video/webm';
  return null;
}

/** The type of a clip with this name, or why it is refused. A name without an extension claims nothing. */
export function checkType(name: string, head: Uint8Array): { ok: true; mime: MediaMime } | { ok: false; reason: 'bad-type' | 'type-mismatch' } {
  const mime = sniffMime(head);
  if (!mime) return { ok: false, reason: 'bad-type' };
  const ext = /\.([^./\\]*)$/.exec(name)?.[1]?.toLowerCase();
  return ext === undefined || (MEDIA_TYPES[mime] as readonly string[]).includes(ext) ? { ok: true, mime } : { ok: false, reason: 'type-mismatch' };
}

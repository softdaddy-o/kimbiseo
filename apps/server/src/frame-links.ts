import { Parser } from 'parse5';
import type { DefaultTreeAdapterMap, Token } from 'parse5';

/**
 * The links of an html report as the frame serves them (docs/architecture/reports.md, "An html report in a frame"). A link that opens inside the frame shows a
 * broken box: other sites refuse to be framed and this server's own page refuses it too. So the served copy says for each link where it opens; the stored file
 * and its hash stay as they were attached. What is a tag, an attribute or a comment is decided by an html parser that follows the rules of the browsers: a
 * reader of its own that missed a link would leave it the target and the `rel=opener` that the report wrote.
 */
export type LinkKind = 'section' | 'page' | 'web' | 'none';

/** What an address in a report is: a place in the report, a route of this server's page (`#/item/...`), an address for a new tab, or nothing that can be opened (a script, embedded data, a file beside the report). */
export function linkKind(value: string): { kind: LinkKind; href: string } {
  // A browser drops control characters around an address, and tabs and line ends anywhere in it.
  let from = 0;
  let to = value.length;
  while (from < to && value.charCodeAt(from) <= 0x20) from++;
  while (to > from && value.charCodeAt(to - 1) <= 0x20) to--;
  const href = value.slice(from, to).replace(/[\t\n\r]/g, '');
  if (href.startsWith('#/')) return { kind: 'page', href: `/${href}` };
  if (href.startsWith('#')) return { kind: 'section', href };
  return { kind: /^(?:https?|mailto|tel):|^[/\\]{2}[^/\\]|^\/(?:#|$)/i.test(href) ? 'web' : 'none', href };
}

type Tag = Token.TagToken;

/** Browsers stop nesting elements at 512, and the time of the parser grows with the depth, so a deeper document is not shown. Time spent any other way is bounded by the caller (frame-document.ts). */
const MAX_DEPTH = 512;
class TooHeavy extends Error {}
export const NOT_SHOWN = '<!doctype html><p>This report cannot be shown: its elements are nested too deep or too tangled.</p>';

/** Keeps every link tag the parser meets, also one that it then leaves out of the document: a newer browser may keep it there. */
class LinkParser extends Parser<DefaultTreeAdapterMap> {
  readonly links: Tag[] = [];
  override onStartTag(token: Tag): void {
    if (token.tagName === 'a' || token.tagName === 'area') this.links.push({ ...token, attrs: token.attrs.map((a) => ({ ...a })) });
    super.onStartTag(token);
    if (this.openElements.stackTop > MAX_DEPTH) throw new TooHeavy();
  }
}

const escaped = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const isAddress = (name: string): boolean => name === 'href' || name === 'xlink:href';

/** The start tag written anew: one attribute per name, the address and the place it opens decided here. A link without an address gets the same, since an svg animation could still give it one. */
function linkTag(tag: Tag): string {
  const main = tag.attrs.find((a) => a.name === 'href') ?? tag.attrs.find((a) => a.name === 'xlink:href');
  const attributes = tag.attrs.flatMap((a) => {
    if (a.name === 'target' || a.name === 'rel') return [];
    if (!isAddress(a.name)) return [a];
    const { kind, href } = linkKind(a.value);
    return kind === 'none' ? [] : [{ name: a.name, value: href }];
  });
  attributes.push({ name: 'target', value: main && linkKind(main.value).kind === 'section' ? '_self' : '_blank' }, { name: 'rel', value: 'noopener noreferrer' });
  return `<${tag.tagName}${attributes.map((a) => ` ${a.name}="${escaped(a.value)}"`).join('')}${tag.selfClosing ? '/' : ''}>`;
}

export function withFrameLinks(html: string): string {
  // The frame runs no script, so the parser reads `noscript` as a browser does there.
  const parser = new LinkParser({ sourceCodeLocationInfo: true, scriptingEnabled: false });
  const bom = html.startsWith('\uFEFF') ? 1 : 0;
  const text = html.slice(bom);
  try {
    parser.tokenizer.write(text, true);
  } catch (e) {
    if (e instanceof TooHeavy) return NOT_SHOWN;
    throw e;
  }
  // The base goes inside the head that the report wrote; without one, behind its html tag or its doctype. Earlier it would replace that head, or switch the document to quirks mode.
  const child = (of: { childNodes: DefaultTreeAdapterMap['childNode'][] } | undefined, name: string) => of?.childNodes.find((n) => n.nodeName === name) as DefaultTreeAdapterMap['element'] | undefined;
  const root = child(parser.document, 'html');
  const at = child(root, 'head')?.sourceCodeLocation?.startTag?.endOffset ?? root?.sourceCodeLocation?.startTag?.endOffset ?? child(parser.document, '#documentType')?.sourceCodeLocation?.endOffset ?? 0;
  const edits = [{ start: at, end: at, text: '<base target="_blank">' }];
  for (const tag of parser.links) {
    if (tag.location) edits.push({ start: tag.location.startOffset, end: tag.location.endOffset, text: linkTag(tag) });
  }
  const out: string[] = [html.slice(0, bom)];
  let copied = 0;
  for (const e of edits) {
    out.push(text.slice(copied, e.start), e.text);
    copied = e.end;
  }
  out.push(text.slice(copied));
  return out.join('');
}

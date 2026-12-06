// Jira REST v3 carries rich text as Atlassian Document Format (ADF). The core reads and writes plain text only, so the plugin
// converts at the edge: ADF to text when reading (descriptions, comments, so that `/answer <option>` is found), text to ADF when writing.

type Node = { type?: unknown; text?: unknown; attrs?: Record<string, unknown>; content?: unknown };

const children = (n: Node): Node[] => (Array.isArray(n.content) ? (n.content as Node[]).filter((c) => c && typeof c === 'object') : []);

function inline(n: Node): string {
  switch (n.type) {
    case 'text':
      return typeof n.text === 'string' ? n.text : '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return typeof n.attrs?.text === 'string' ? n.attrs.text : '@user';
    case 'emoji':
      return typeof n.attrs?.text === 'string' ? n.attrs.text : typeof n.attrs?.shortName === 'string' ? n.attrs.shortName : '';
    case 'inlineCard':
      return typeof n.attrs?.url === 'string' ? n.attrs.url : '';
    default:
      return children(n).map(inline).join('');
  }
}

function block(n: Node, depth: number): string {
  switch (n.type) {
    case 'paragraph':
    case 'heading':
    case 'codeBlock':
      return inline(n);
    case 'rule':
      return '---';
    case 'bulletList':
      return children(n)
        .map((li) => `${'  '.repeat(depth)}- ${block(li, depth + 1)}`)
        .join('\n');
    case 'orderedList':
      return children(n)
        .map((li, i) => `${'  '.repeat(depth)}${i + 1}. ${block(li, depth + 1)}`)
        .join('\n');
    case 'blockquote':
      return children(n)
        .map((c) => block(c, depth))
        .join('\n')
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
    case 'tableRow':
      return children(n)
        .map((c) => block(c, depth))
        .join(' | ');
    case 'text':
    case 'hardBreak':
    case 'mention':
    case 'emoji':
    case 'inlineCard':
      return inline(n);
    default:
      return children(n)
        .map((c) => block(c, depth))
        .filter((t) => t.length > 0)
        .join('\n');
  }
}

/** Plain text of an ADF document (or of a plain string, which older sites and fakes still send). Anything else is empty text. */
export function adfToText(doc: unknown): string {
  if (typeof doc === 'string') return doc;
  if (!doc || typeof doc !== 'object') return '';
  return block(doc as Node, 0).replace(/\s+$/g, '');
}

/** A minimal ADF document: one paragraph per line of the text. */
export function textToAdf(text: string): { type: 'doc'; version: 1; content: unknown[] } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return {
    type: 'doc',
    version: 1,
    content: lines.map((line) => (line.length ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph', content: [] })),
  };
}

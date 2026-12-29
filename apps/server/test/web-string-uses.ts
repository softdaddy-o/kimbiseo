// Which English texts the served page hands to its translator T(), read from the page itself: the literal calls, the fixed text of the
// markup, and for every call whose argument is not a literal, the table it reads. A new call of that kind has no table here and is reported.
import { readFileSync } from 'node:fs';
// @ts-expect-error jsdom ships no types here
import { JSDOM } from 'jsdom';
import { ACTION_KINDS, ACTION_OF_ASK, BRIEF_FLAWS, MISSING_WORDS, OPTION_LABELS, OWN_WORDS, SPEC_WHY, STATUS_PHRASES } from '@kimbiseo/contracts';
import { chatPageHtml } from '../src/chat-page.js';

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const unquote = (s: string): string => s.replace(/\\(.)/g, '$1');
const QUOTED = String.raw`'((?:[^'\\\n]|\\.)*)'`;
const all = (text: string, pattern: string): string[] => [...text.matchAll(new RegExp(pattern, 'g'))].map((m) => unquote(m[1]!));

const html = chatPageHtml('n', 2, 1, {});
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).join('\n');

/** The object literal declared as `var <name> = {...}` in the page script, evaluated with its own T calls left as the plain text. */
function table(name: string): Record<string, unknown> {
  const m = new RegExp(`var ${name} = (\\{.*\\});`).exec(script);
  if (!m) throw new Error(`the page script declares no table ${name}`);
  return new Function('T', `return ${m[1]!};`)((s: string) => s) as Record<string, unknown>;
}
const values = (name: string): string[] => Object.values(table(name)).map(String);

/** The fixed text of the markup, which the page translates once at start. */
function markupTexts(): string[] {
  const doc = new JSDOM(html).window.document;
  const out = [doc.title];
  for (const n of doc.body.querySelectorAll('*')) {
    if (n.tagName === 'SCRIPT' || n.tagName === 'STYLE') continue;
    for (const a of ['placeholder', 'aria-label', 'title']) out.push(n.getAttribute(a) ?? '');
    for (const c of n.childNodes) if (c.nodeType === 3) out.push(c.textContent ?? '');
  }
  return out.map((s) => s.trim()).filter((s) => /[A-Za-z]{2}/.test(s));
}

/** The argument of every `T(` call of the script, as written, up to the comma or parenthesis that ends it. */
function callArguments(): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(/(?<![\w$.])T\(/g)) {
    if (/function\s+$/.test(script.slice(Math.max(0, m.index - 10), m.index))) continue;
    let depth = 0;
    let quote = '';
    let i = m.index + 2;
    for (; i < script.length; i++) {
      const c = script[i]!;
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = '';
      } else if (c === '\'' || c === '"') quote = c;
      else if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') { if (depth === 0) break; depth--; } else if (c === ',' && depth === 0) break;
    }
    out.push(script.slice(m.index + 2, i).trim());
  }
  return out;
}

export function webStringUses(): { keys: string[]; unknown: string[] } {
  const contracts = (file: string): string => source(`../../../packages/contracts/src/${file}`);
  const record = (file: string, name: string): string[] => {
    const body = new RegExp(`const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\};`).exec(contracts(file));
    if (!body) throw new Error(`${file} declares no table ${name}`);
    return all(body[1]!, `:\\s*${QUOTED}`);
  };
  /** The key source of each argument that is not a literal. An empty list: the text is the owner's own, or is covered by another row. */
  const report = source('../src/web/report-logic.ts');
  const reportMessages = (): string[] => [
    ...all(report, `\\bm\\(\\s*${QUOTED}`),
    ...all(report, `\\bpart\\(\\s*'[^']*',\\s*${QUOTED}`),
    ...['WAKE_TEXT', 'STUCK_NEXT', 'PASS_OVER'].flatMap(values),
    ...all(/var SERVER_TEXT = (\[.*\]);/.exec(script)![1]!, QUOTED),
  ];
  const sectionTitles = (): string[] => all(report, `\\bsec\\(\\s*'[^']*',\\s*${QUOTED}`);
  const none = (): string[] => [];
  const reasons = (): string[] => all(/var REASONS = \{([\s\S]*?)\n  \};/.exec(source('../src/web/todo-logic.ts'))![1]!, `:\\s*${QUOTED}`);
  /** The key source of each argument that is not a literal. `none`: the text of the markup (read above) or a text of the owner's own data. */
  const indirect: Record<string, () => string[]> = {
    'document.title': none,
    'n.getAttribute(a)': none,
    'trimmed': none,
    'labels[k]': () => Object.values(ACTION_OF_ASK).map((a) => ACTION_KINDS[a].label),
    'ask.headline': () => record('attention-text.ts', 'HEADLINE'),
    'ask.conclusion': () => record('attention-text.ts', 'CONCLUSION'),
    'st.key': () => all(contracts('state-label.ts'), `\\bkey:\\s*${QUOTED}`),
    "k + ':'": () => /\(([A-Za-z|]+)\): \/gm/.exec(script)![1]!.split('|').map((k) => `${k}:`),
    'm': () => ['not stated by the requester'],
    'x.label': () => all(/var BODY_PARTS = (\[.*\]);/.exec(script)![1]!, `,\\s*${QUOTED}\\]`),
    'DOC_REFUSAL[d && d.reason] || DOC_REFUSAL.unavailable': () => values('DOC_REFUSAL'),
    'GONE_TEXT.evicted': () => values('GONE_TEXT'),
    'm.lost ? GONE_TEXT.lost : GONE_TEXT[m.state] || GONE_TEXT.evicted': () => values('GONE_TEXT'),
    'p.en': () => all(source('../src/web/board-logic.ts'), `\\ben:\\s*${QUOTED}`),
    'k.label': () => all(/var HEAD_KEYS = (\[.*\]);/.exec(script)![1]!, `\\['[^']*',\\s*${QUOTED}`),
    'msg.en': reportMessages,
    'w.name': () => Object.values(table('HELD_BY') as Record<string, { name: string; fixed?: boolean }>).filter((w) => w.fixed).map((w) => w.name),
    's.title': sectionTitles,
    's.emptyNote': () => all(report, `\\bemptyNote:[^\\n]*?\\?\\s*${QUOTED}`),
    'w.hint': () => all(/var OWN_HINT = \{([\s\S]*?)\};/.exec(source('../src/web/todo-logic.ts'))![1]!, `:\\s*${QUOTED}`),
    'g.label': () => Object.values(ACTION_KINDS).map((k) => k.label),
    'WORDS[set][value]': () => Object.values((/\n  var WORDS = (\{[\s\S]*?\n  \});/.exec(script) ? new Function(`return ${/\n  var WORDS = (\{[\s\S]*?\n  \});/.exec(script)![1]!};`)() : {}) as Record<string, Record<string, string>>).flatMap((set) => Object.values(set)),
    'a.reason': () => all(/function answerFor\([\s\S]*?\n    \}\n/.exec(script)![0], `reason: ${QUOTED}`),
    'n.word': () => all(contracts('owner-card.ts'), `\\bword:\\s*${QUOTED}`),
    'r.text': () => all(contracts('owner-card.ts'), `\\btext:\\s*${QUOTED}, fixed: true`),
    'TD.OWN_WORDS': () => [OWN_WORDS],
    'say.key': () => [...all(contracts('attention-text.ts'), `tr\\(${QUOTED}`).filter((k) => k.startsWith('The task ')), ...Object.values(OPTION_LABELS), ...Object.values(MISSING_WORDS), ...Object.values(SPEC_WHY), 'Item {path}',
      ...['owner-card.ts', 'brief.ts'].flatMap((f) => all(contracts(f), `(?:cardSentence|lineOf|\\bline)\\(${QUOTED}`)), ...all(contracts('owner-card.ts'), `[?:] ${QUOTED}(?=[,)])`).filter((k) => /[ ]/.test(k)), 'its sentence has a flaw: {flaw}'],
    'v': () => [...Object.values(STATUS_PHRASES), ...Object.values(BRIEF_FLAWS), ...Object.values((/const PLAN_WHY[^=]*= \{([\s\S]*?)\n\};/.exec(contracts('owner-card.ts')) ? record('owner-card.ts', 'PLAN_WHY') : []))],
    'REVIEW_LABELS[id]': () => values('REVIEW_LABELS'),
    'root.KimTodo.reasonText(reason)': reasons,
    't.label': () => ['In review', 'Question open'],
    'r.label': () => {
      const card = contracts('owner-card.ts');
      return [...all(card, `\\blabel:\\s*${QUOTED}`), ...all(card, `\\blabel: kind === 'decide' \\? ${QUOTED}`), ...all(card, `\\blabel: kind === 'decide' \\? '[^']*' : ${QUOTED}`)];
    },
  };
  const keys = new Set<string>([...all(script, `(?<![\\w$.])T\\(\\s*${QUOTED}\\s*[,)]`), ...markupTexts()]);
  const unknown = new Set<string>();
  for (const arg of callArguments()) {
    if (new RegExp(`^${QUOTED}$`).test(arg)) continue;
    const from = indirect[arg];
    if (from) for (const k of from()) keys.add(k);
    else unknown.add(arg);
  }
  // A text that is only a value (`{q}`) has nothing to translate.
  return { keys: [...keys].filter((k) => k !== '' && !/^\{\w+\}$/.test(k)).sort(), unknown: [...unknown].sort() };
}

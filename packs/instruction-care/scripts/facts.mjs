// Gathers the facts of the weekly instruction care. Read only: it runs `kim report words` and `kim decision list`,
// and prints the rules and the facts.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CUT = 600;

const option = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i < 0 ? fallback : process.argv[i + 1];
};
const days = Number(option('--days', '7'));
if (!Number.isInteger(days) || days < 1) throw new Error('--days needs a whole number of days');
const rulesFile = option('--rules', join(dirname(fileURLToPath(import.meta.url)), '..', 'learn.md'));
const rules = readFileSync(rulesFile, 'utf8');
const cli = process.env.KIM_CLI;
if (!cli) throw new Error('run this as `kim instruction-care facts`');

const kim = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
const since = new Date(Date.now() - days * 86_400_000).toISOString();
const short = (text) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > CUT ? `${one.slice(0, CUT)} [cut]` : one;
};
const unread = [];
const read = (what, fn, empty) => {
  try {
    return fn();
  } catch (e) {
    unread.push(`${what}: ${short(e.stderr || e.message)}`);
    return empty;
  }
};

// Which words are the owner's is decided by the ledger, not here. Both reads go through the running server only: opening the ledger
// here without a server could change its database.
const said = read('words of the owner (kim report words)', () => {
  const r = kim('report', 'words', '--since', since);
  if (r.cut > 0) unread.push(`at least ${r.cut} older entries of the owner did not fit`);
  return r.entries.flatMap((e) => e.words.map((text) => ({ at: e.at, task: e.taskId, text })));
}, []);

const decisions = read('decisions (kim decision list)', () => {
  const all = kim('decision', 'list', '--server');
  const rows = Array.isArray(all) ? all : all.decisions;
  if (rows.length >= 1000) unread.push('the decision list is at its limit of 1000: some decisions may be missing');
  return rows.filter((d) => d.meta?.state === 'decided' && d.meta.decidedAt >= since);
}, []);
const list = (rows) => (rows.length ? rows.join('\n') : '(none)');
const facts = [
  `# Facts since ${since}`,
  unread.length ? `\n## Could not be read\n${unread.map((u) => `- ${u}`).join('\n')}` : '',
  `\n## Owner words (${said.length}, newest first)`,
  list(said.map((s) => `- ${s.at.slice(0, 10)} #${s.task}: ${short(s.text)}`)),
  `\n## Decisions (${decisions.length})`,
  list(
    decisions.map((d) => {
      const m = d.meta;
      return `- #${d.taskId} recommended ${m.recommend ?? '-'}, ${m.answer ? `answered in their own words "${short(m.answer)}"` : `chosen ${m.chosen ?? '-'}`}: ${short(m.question)}${m.note ? ` | note: ${short(m.note)}` : ''}`;
    }),
  ),
  '',
].join('\n');

// Everything goes to the output: this script writes and removes no file.
console.log(rules.trimEnd());
console.log(`\nCounts: ${said.length} owner words, ${decisions.length} decisions, ${unread.length} unreadable\n`);
console.log(facts);

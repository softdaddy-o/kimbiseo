// A tiny stand-in for the p4 command: state lives in the JSON file named by FAKE_P4_STATE.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FAKE_P4_STATE;
const st = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(st));
let a = process.argv.slice(2);
while (['-p', '-u', '-c'].includes(a[0])) a = a.slice(2);
if (a[0] === '-ztag') a = a.slice(1);
const tag = (rows) => rows.map((r) => Object.entries(r).map(([k, v]) => `... ${k} ${v}`).join('\n')).join('\n\n') + '\n';
if (a[0] === 'info') process.stdout.write(tag([{ userName: 'u1', clientName: 'c1', clientRoot: st.root }]));
else if (a[0] === 'change' && a[1] === '-o' && a[2]) process.stdout.write(tag([{ Change: a[2], Status: st.changes[a[2]] ?? 'none' }].filter(() => st.changes[a[2]])));
else if (a[0] === 'change' && a[1] === '-o') process.stdout.write('Change:\tnew\n\nClient:\tc1\n\nUser:\tu1\n\nStatus:\tnew\n\nDescription:\n\t<enter description here>\n\nFiles:\n\t//depot/x#1\n');
else if (a[0] === 'change' && a[1] === '-i') {
  const text = readFileSync(0, 'utf8');
  if (/\/\/depot/.test(text)) { console.error('files must not be in the new change'); process.exit(1); }
  st.next += 1; st.changes[st.next] = 'pending'; st.descriptions = { ...(st.descriptions ?? {}), [st.next]: text }; save();
  process.stdout.write(`Change ${st.next} created.\n`);
} else if (a[0] === 'changes' && a.includes('pending')) process.stdout.write((st.pending ?? []).length ? tag(st.pending.map((c) => ({ change: c.change, user: 'u1', client: 'c1', status: 'pending', desc: c.desc }))) : '');
else if (a[0] === 'opened' && a[1] === '-c') process.stdout.write(tag((st.openedIn ?? {})[a[2]] ?? []));
else if (a[0] === 'fstat') {
  const ch = a[a.indexOf('-e') + 1];
  const hit = a.includes('-Rs') ? (st.shelvedIn ?? []).includes(ch) : (st.unresolvedIn ?? []).includes(ch);
  process.stdout.write(hit ? tag([{ depotFile: '//depot/a.cpp' }]) : '');
} else if (a[0] === 'changes') process.stdout.write(st.submitted.length ? tag([{ change: st.submitted.at(-1) }]) : '');
else if (a[0] === 'opened') process.stdout.write(st.opened.length ? tag(st.opened) : '');
else { console.error('unsupported ' + a.join(' ')); process.exit(1); }

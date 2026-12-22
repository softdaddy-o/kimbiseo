// A tiny stand-in for the p4 command: state lives in the JSON file named by FAKE_P4_STATE.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FAKE_P4_STATE;
const st = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(st));
let a = process.argv.slice(2);
while (['-p', '-u', '-c'].includes(a[0])) a = a.slice(2);
if (a[0] === '-ztag') a = a.slice(1);
const tag = (rows) => rows.map((r) => Object.entries(r).map(([k, v]) => `... ${k} ${v}`).join('\n')).join('\n\n') + '\n';
if (st.failOpenedAll && a[0] === 'opened' && a[1] === '-a') { console.error('cannot reach the server'); process.exit(1); }
if (st.fail && a[0] !== 'info') { console.error('server unreachable'); process.exit(1); }
if (a[0] === 'info') process.stdout.write(tag([{ userName: 'u1', clientName: 'c1', clientRoot: st.root, ...(st.serverID ? { serverID: st.serverID } : {}) }]));
else if (a[0] === 'change' && a[1] === '-o' && a[2]) {
  if (!st.changes[a[2]]) { console.error(`Change ${a[2]} unknown.`); process.exit(1); }
  process.stdout.write(tag([{ Change: a[2], Status: st.changes[a[2]], ...((st.changeInfo ?? {})[a[2]]?.Identity ? { Identity: st.changeInfo[a[2]].Identity } : {}), User: (st.changeInfo ?? {})[a[2]]?.User ?? 'u1', Client: (st.changeInfo ?? {})[a[2]]?.Client ?? 'c1', ...((st.descriptions ?? {})[a[2]] ? { Description: descriptionOf(String(st.descriptions[a[2]])) } : {}) }]));
}
else if (a[0] === 'change' && a[1] === '-d' && a[2]) { if (!st.changes[a[2]]) { console.error(`Change ${a[2]} unknown.`); process.exit(1); } delete st.changes[a[2]]; st.discarded = [...(st.discarded ?? []), a[2]]; save(); process.stdout.write(`Change ${a[2]} deleted.\n`); }
else if (a[0] === 'change' && a[1] === '-o') process.stdout.write('Change:\tnew\n\nClient:\tc1\n\nUser:\tu1\n\nStatus:\tnew\n\nDescription:\n\t<enter description here>\n\nFiles:\n\t//depot/x#1\n');
else if (a[0] === 'change' && a[1] === '-i') {
  const text = readFileSync(0, 'utf8');
  if (/\/\/depot/.test(text)) { console.error('files must not be in the new change'); process.exit(1); }
  st.next += 1; st.changes[st.next] = 'pending'; st.descriptions = { ...(st.descriptions ?? {}), [st.next]: text }; save();
  process.stdout.write(`Change ${st.next} created.\n`);
} else if (a[0] === 'changes' && a.includes('pending')) process.stdout.write((st.pending ?? []).length ? tag(st.pending.map((c) => ({ change: c.change, user: 'u1', client: 'c1', status: 'pending', desc: c.desc }))) : '');
else if (a[0] === 'describe') {
  if (st.failDescribe) { console.error('cannot reach the server'); process.exit(1); }
  const r = a.includes('-O') ? (st.renumbered ?? {})[a[a.length - 1]] : undefined;
  if (r) process.stdout.write(tag([{ change: r, status: 'submitted' }]));
  else { console.error('4242 - no such changelist.'); process.exit(1); }
} else if (a[0] === 'opened' && a[1] === '-a') process.stdout.write(tag((st.openedAll ?? []).filter((r) => r.depotFile === a[2])));
else if (a[0] === 'fstat' && (a[1] ?? '').startsWith('//')) process.stdout.write(tag(((st.fstat ?? {})[a[1]] ? [(st.fstat)[a[1]]] : [])));
else if (a[0] === 'opened' && a[1] === '-c') process.stdout.write(tag((st.openedIn ?? {})[a[2]] ?? []));
else if (a[0] === 'fstat') {
  const ch = a[a.indexOf('-e') + 1];
  const hit = a.includes('-Rs') ? (st.shelvedIn ?? []).includes(ch) : (st.unresolvedIn ?? []).includes(ch);
  process.stdout.write(hit ? tag([{ depotFile: '//depot/a.cpp' }]) : '');
} else if (a[0] === 'changes') process.stdout.write(st.submitted.length ? tag([...st.submitted].reverse().slice(0, a.includes('-m') ? Number(a[a.indexOf('-m') + 1]) : undefined).map((c) => ({ change: c }))) : '');
else if (a[0] === 'opened') process.stdout.write(st.opened.length ? tag(st.opened) : '');
else { console.error('unsupported ' + a.join(' ')); process.exit(1); }

// The description of a stored change spec as `change -o` reports it under -ztag: the indented lines after `Description:`, tab-stripped, joined with a space.
function descriptionOf(text) {
  const m = /Description:\s*\n((?:\t[^\n]*\n?|\n(?=\t))*)/.exec(text);
  const body = m ? m[1] : text;
  return body.split('\n').map((l) => l.replace(/^\t/, '')).join(' ').replace(/\s+/g, ' ').trim();
}

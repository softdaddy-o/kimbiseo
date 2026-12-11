#!/usr/bin/env node
// Tells whether a pending change list would be handed in now. Read only: it calls only change -o, client -o,
// describe -s, fstat and print. See "Submit readiness" in packs/p4/README.md.
//   node submit-ready.mjs <change> [--p4 <bin>] [--server <addr>] [--user <name>] [--content-check <command>] [--json]
// Exit code: 0 ready, 1 not-ready, 2 undecidable (or a usage error).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'kim.p4.submit-ready/1';
const MAX_FILES = 8;
const CHECKED_ACTIONS = new Set(['add', 'edit', 'integrate', 'branch', 'move/add']);
const NEW_FILE_ACTIONS = new Set(['add', 'branch', 'move/add']);

// Parses -ztag output into records. A new record starts at `depotFile` or at a repeated key.
/** The error p4 printed (the last line that is not a tagged field), so an undecidable result says why; empty when there is none. */
export function p4Why(res) {
  const lines = String(res && res.stdout ? res.stdout : '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('... '));
  const last = lines[lines.length - 1];
  return last ? ` (p4: ${last.slice(0, 160)})` : '';
}

export function parseTagged(text) {
  const rows = [];
  let cur = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^(?:\.\.\. )+(\w+)(?: (.*))?$/.exec(line);
    if (!m) continue;
    const k = m[1];
    const v = m[2] ?? '';
    if (!cur || k === 'depotFile' || k in cur) {
      cur = {};
      rows.push(cur);
    }
    cur[k] = v;
  }
  return rows;
}

// The only p4 commands this script may run. `resolve` only with -n, `change` and `client` only with -o.
export const ALLOWED_COMMANDS = Object.freeze(['opened', 'describe', 'fstat', 'resolve', 'print', 'changes', 'change', 'client']);
const WITH_VALUE = new Set(['-c', '-H', '-p', '-u']);

// Throws unless the p4 arguments (after the global options) run an allowed read-only command.
export function assertReadOnly(args) {
  let i = 0;
  while (i < args.length && String(args[i]).startsWith('-')) i += WITH_VALUE.has(args[i]) ? 2 : 1;
  const cmd = args[i];
  const rest = args.slice(i + 1);
  if (!ALLOWED_COMMANDS.includes(cmd)) throw new Error(`p4 ${cmd ?? '(none)'} is not a read-only command of this script`);
  if (cmd === 'resolve' && !rest.includes('-n')) throw new Error('p4 resolve is allowed only with -n');
  if ((cmd === 'change' || cmd === 'client') && !rest.includes('-o')) throw new Error(`p4 ${cmd} is allowed only with -o`);
}

// Wraps a p4 runner so that every call is checked first and a refused call never reaches the runner.
export function readOnly(p4) {
  return (args) => {
    assertReadOnly(args);
    return p4(args);
  };
}

const hasKey = (rec, name) => Object.keys(rec).some((k) => k === name || new RegExp(`^${name}\\d+$`).test(k));

function limited(files) {
  return [...new Set(files)].slice(0, MAX_FILES);
}

function item(code, detail, files = []) {
  const all = [...new Set(files)];
  const text = all.length > MAX_FILES ? `${detail} (${all.length} files, first ${MAX_FILES} listed)` : all.length ? `${detail} (${all.length} file${all.length === 1 ? '' : 's'})` : detail;
  return { code, detail: text, files: limited(all) };
}

export function exitCode(doc) {
  return doc.verdict === 'ready' ? 0 : doc.verdict === 'not-ready' ? 1 : 2;
}

export function checkReady({ change, p4: rawP4, hostname = osHostname(), contentCheck = null, printShelved = null, readLocal = null, tempDir = tmpdir() }) {
  const p4 = readOnly(rawP4);
  const doc = {
    schema: SCHEMA,
    change: String(change),
    client: '',
    host: null,
    remote: false,
    verdict: 'undecidable',
    reasons: [],
    warnings: [],
    content: { ran: false, source: null, basis: null, findings: [] },
    submitted: null,
  };
  const reasons = doc.reasons;
  const warnings = doc.warnings;
  const run = (args) => {
    try {
      const r = p4(args);
      return r && typeof r === 'object' ? { stdout: String(r.stdout ?? ''), status: r.status ?? 0 } : { stdout: '', status: 1 };
    } catch {
      return { stdout: '', status: 1 };
    }
  };
  const undecidable = (code, detail) => {
    reasons.push(item(code, detail));
    doc.verdict = 'undecidable';
    return doc;
  };

  // Step 1: the change list.
  const spec = run(['-ztag', 'change', '-o', doc.change]);
  const specRec = parseTagged(spec.stdout)[0];
  if (spec.status !== 0 || !specRec || !specRec.Status) return undecidable('change-unreadable', `change list ${doc.change} could not be read (unknown number or no access to the server)${p4Why(spec)}`);
  doc.client = specRec.Client ?? '';
  if (specRec.Status === 'submitted') {
    const d = parseTagged(run(['-ztag', 'describe', '-s', doc.change]).stdout)[0];
    doc.submitted = d?.change ?? doc.change;
    reasons.push(item('already-submitted', `change list ${doc.change} is already submitted as ${doc.submitted}`));
    doc.verdict = 'not-ready';
    return doc;
  }

  // Step 2: its client.
  let remote = false;
  if (doc.client) {
    const c = run(['-ztag', 'client', '-o', doc.client]);
    const rec = parseTagged(c.stdout)[0];
    if (c.status !== 0 || !rec) {
      warnings.push(item('client-unreadable', `client ${doc.client} could not be read; it is treated as local`));
    } else {
      doc.host = rec.Host ? rec.Host : null;
      remote = doc.host !== null && doc.host.toLowerCase() !== String(hostname).toLowerCase();
    }
  }
  doc.remote = remote;
  const scope = [...(doc.client ? ['-c', doc.client] : []), ...(remote ? ['-H', doc.host] : [])];
  // A non-zero exit that says "no such file" is an empty result, not a failure.
  const query = (flag, ...extra) => {
    const r = run(['-ztag', ...scope, 'fstat', flag, ...extra, '-e', doc.change, '//...']);
    return r.status !== 0 && /no such file/i.test(r.stdout) ? { stdout: '', status: 0 } : r;
  };

  // Step 3 and the checks that read its records.
  const openRes = query('-Ro');
  if (openRes.status !== 0) return undecidable('p4-failed', `the open files of the change list could not be read${p4Why(openRes)}`);
  const open = parseTagged(openRes.stdout).filter((r) => r.depotFile);
  if (open.length === 0) reasons.push(item('no-open-files', `change list ${doc.change} has no open files`));

  // Step 4: shelved files.
  const shelvedRes = query('-Rs');
  if (shelvedRes.status !== 0) return undecidable('p4-failed', `the shelved files of the change list could not be read${p4Why(shelvedRes)}`);
  const shelved = parseTagged(shelvedRes.stdout).filter((r) => r.depotFile).map((r) => r.depotFile);
  if (shelved.length) reasons.push(item('shelved-files', 'the change list has shelved files; delete the shelf after checking it matches', shelved));
  if (shelved.length && remote) {
    warnings.push(item('shelf-match-unknown', 'the open content is not on the server, so it is not known whether the shelf matches it', shelved));
  } else if (shelved.length && readLocal) {
    // The shelved digests come from describe -S -s (indexed fields depotFile0, digest0, ...).
    const d = run(['-ztag', 'describe', '-S', '-s', doc.change]);
    const rec = parseTagged(d.stdout)[0] ?? {};
    const digestOf = new Map();
    for (const [k, v] of Object.entries(rec)) {
      const m = /^depotFile(\d+)$/.exec(k);
      if (m && rec[`digest${m[1]}`]) digestOf.set(v, rec[`digest${m[1]}`].toUpperCase());
    }
    if (d.status !== 0 || digestOf.size === 0) {
      warnings.push(item('shelf-match-unknown', 'the digests of the shelved files could not be read', shelved));
    } else {
      const stale = [];
      const unknown = [];
      for (const r of open) {
        const want = digestOf.get(r.depotFile);
        if (!want || !r.clientFile) continue;
        const [base = '', ...mods] = String(r.type ?? '').split('+');
        const keywords = mods.join('').includes('k');
        if (base === 'utf16' || keywords) {
          unknown.push(r.depotFile);
          continue;
        }
        try {
          let bytes = readLocal(r.clientFile);
          if (base === 'text' || base === 'unicode' || base === 'utf8') bytes = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
          if (createHash('md5').update(bytes).digest('hex').toUpperCase() !== want) stale.push(r.depotFile);
        } catch {
          unknown.push(r.depotFile);
        }
      }
      if (stale.length) reasons.push(item('shelf-stale', 'the open files differ from their shelved revisions', stale));
      if (unknown.length) warnings.push(item('shelf-match-unknown', 'these files cannot be compared with their shelved revisions (utf16 or keyword-expanded type, or unreadable)', unknown));
    }
  }

  // Step 5: files to resolve.
  const resolveRes = query('-Ru');
  if (resolveRes.status !== 0) return undecidable('p4-failed', `the unresolved files of the change list could not be read${p4Why(resolveRes)}`);
  const unresolved = parseTagged(resolveRes.stdout).filter((r) => r.depotFile).map((r) => r.depotFile);
  if (unresolved.length) reasons.push(item('needs-resolve', 'files need to be resolved', unresolved));

  // Step 6: head revision.
  const behind = open.filter((r) => {
    if (NEW_FILE_ACTIONS.has(r.action) || r.haveRev === undefined || r.headRev === undefined) return false;
    const have = Number(r.haveRev);
    const head = Number(r.headRev);
    return Number.isFinite(have) && Number.isFinite(head) && have < head;
  });
  if (behind.length) reasons.push(item('not-at-head', 'files are not at the head revision', behind.map((r) => r.depotFile)));

  // Step 7: locks.
  const locked = open.filter((r) => hasKey(r, 'otherLock'));
  if (locked.length) reasons.push(item('locked-by-other', 'files are locked by someone else', locked.map((r) => r.depotFile)));
  const others = open.filter((r) => hasKey(r, 'otherOpen'));
  if (others.length) warnings.push(item('other-open', 'files are also open in other workspaces', others.map((r) => r.depotFile)));

  // Step 8: content.
  const toCheck = open.filter((r) => CHECKED_ACTIONS.has(r.action));
  if (contentCheck && toCheck.length) {
    const files = [];
    const unreadable = [];
    const sources = new Set();
    const shelfSet = new Set(shelved);
    toCheck.forEach((r, i) => {
      if (!remote) {
        if (r.clientFile) {
          files.push({ depotFile: r.depotFile, path: r.clientFile, action: r.action });
          sources.add('local');
        } else unreadable.push(r.depotFile);
        return;
      }
      if (!shelfSet.has(r.depotFile) || !printShelved) {
        unreadable.push(r.depotFile);
        return;
      }
      const base = r.depotFile.split('/').pop() || 'file';
      const out = join(tempDir, `${i}-${base}`);
      try {
        printShelved(r.depotFile, doc.change, out);
        files.push({ depotFile: r.depotFile, path: out, action: r.action });
        sources.add('shelf');
      } catch {
        unreadable.push(r.depotFile);
      }
    });
    if (unreadable.length) warnings.push(item('content-not-readable-here', 'these files cannot be read here; they were not checked', unreadable));
    if (files.length) {
      doc.content.ran = true;
      doc.content.source = sources.size > 1 ? 'mixed' : [...sources][0];
      if (sources.has('shelf')) doc.content.basis = 'shelf';
      try {
        const out = contentCheck({ change: doc.change, files });
        const findings = out && Array.isArray(out.findings) ? out.findings : null;
        if (!findings) throw new Error('no findings array');
        doc.content.findings = findings;
        const bad = findings.filter((f) => f && f.severity === 'error');
        if (bad.length) reasons.push(item('content-check-failed', `the content check reported ${bad.length} error${bad.length === 1 ? '' : 's'}`, bad.map((f) => f.file).filter((f) => typeof f === 'string' && f !== '')));
      } catch (e) {
        warnings.push(item('content-check-undecidable', `the content check could not give a result: ${e instanceof Error ? e.message : String(e)}`.split('\n')[0]));
      }
    }
  }

  doc.verdict = reasons.length ? 'not-ready' : 'ready';
  return doc;
}

export function formatText(doc) {
  const lines = [`change ${doc.change}: ${doc.verdict}${doc.client ? ` (client ${doc.client}${doc.remote ? `, remote host ${doc.host}` : ''})` : ''}`];
  for (const r of doc.reasons) lines.push(`  reason ${r.code}: ${r.detail}${r.files.length ? ` [${r.files.join(', ')}]` : ''}`);
  for (const w of doc.warnings) lines.push(`  warning ${w.code}: ${w.detail}${w.files.length ? ` [${w.files.join(', ')}]` : ''}`);
  if (doc.content.basis === 'shelf') lines.push('  content checked against the shelved revisions');
  if (doc.submitted) lines.push(`  submitted as ${doc.submitted}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const o = { change: null, p4: 'p4', server: '', user: '', contentCheck: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--p4' || a === '--server' || a === '--user' || a === '--content-check') {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === '--p4') o.p4 = v;
      else if (a === '--server') o.server = v;
      else if (a === '--user') o.user = v;
      else o.contentCheck = v;
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (o.change === null) o.change = a;
    else throw new Error('only one change list number is allowed');
  }
  if (o.change === null || !/^\d+$/.test(o.change)) throw new Error('a change list number is required');
  return o;
}

function mainInner(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`submit-ready: ${e instanceof Error ? e.message : String(e)}\n`);
    process.stderr.write('usage: node submit-ready.mjs <change> [--p4 <bin>] [--server <addr>] [--user <name>] [--content-check <command>] [--json]\n');
    return 2;
  }
  const globals = [...(o.server ? ['-p', o.server] : []), ...(o.user ? ['-u', o.user] : [])];
  const exec = (args) => {
    try {
      assertReadOnly(args);
      const stdout = execFileSync(o.p4, [...globals, ...args], { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, status: 0 };
    } catch (e) {
      return { stdout: String(e && e.stdout ? e.stdout : '') + String(e && e.stderr ? e.stderr : ''), status: typeof e?.status === 'number' && e.status !== 0 ? e.status : 1 };
    }
  };
  const tempDir = mkdtempSync(join(tmpdir(), 'kb-submit-ready-'));
  try {
    const doc = checkReady({
      change: o.change,
      p4: exec,
      hostname: osHostname(),
      tempDir,
      readLocal: (file) => readFileSync(file),
      contentCheck: o.contentCheck
        ? (input) => {
            const r = spawnSync(o.contentCheck, { shell: true, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
            if (r.error) throw r.error;
            if (r.status !== 0) throw new Error(`the content check exited with ${r.status}`);
            return JSON.parse(r.stdout);
          }
        : null,
      printShelved: (depotFile, change, outFile) => {
        const r = exec(['print', '-q', '-o', outFile, `${depotFile}@=${change}`]);
        if (r.status !== 0) throw new Error(`no shelved revision of ${depotFile}`);
      },
    });
    process.stdout.write(o.json ? `${JSON.stringify(doc, null, 2)}\n` : `${formatText(doc)}\n`);
    return exitCode(doc);
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // a temp folder that cannot be removed must not change the verdict
    }
  }
}

export function main(argv) {
  try {
    return mainInner(argv);
  } catch (e) {
    process.stderr.write(`submit-ready: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}

#!/usr/bin/env node
// Public gate: refuses content that must never reach a public repository.
// Modes:
//   --tree                   scan every tracked (and staged) text file
//   --commits <range>        scan commit messages and author emails in a git range
//   --history <range>        scan every added and removed line of every commit patch in a git range
//   --message-file <file>    scan one commit message (used by the commit-msg hook)
// General rules live in this file. A private deny-list (one case-insensitive
// substring per line) is read from KIM_DENYLIST (env, newline separated),
// KIM_DENYLIST_FILE (path), or `git config kimbiseo.denylistFile`. The deny-list
// itself is never stored in the repository and matches are reported by index only.
// In CI (the CI variable is set) an empty deny-list fails the gate: publishing cannot be undone, so the
// gate must not pass just because the secret is missing. Locally it fails too when a remote is on a public
// code host (github.com, gitlab.com, bitbucket.org, codeberg.org), unless `git config kimbiseo.denylistOptional
// true` says this clone never publishes; with no such remote it only warns.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const NOREPLY = /@users\.noreply\.github\.com$/i;

const RULES = [
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    allow: (m) => NOREPLY.test(m) || /@(example|localhost)\b|@example\.(com|org|net)$/i.test(m) },
  { id: 'absolute-drive-path', re: /(?<![A-Za-z])[A-Za-z]:[\/][^\s"'`)]*/g,
    allow: (m) => /^[A-Za-z]:[\/]?$/.test(m) },
  { id: 'home-path', re: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//g, allow: (m) => /\/(user|runner|me|name|you)\/$/i.test(m) },
  { id: 'ticket-number', re: /\b(?:K|FC|WU|NOD)-\d+\b/g },
  { id: 'hangul', re: /[\uAC00-\uD7A3]/g },
  { id: 'tailnet-address', re: /\.ts\.net\b|\btail[0-9a-f]{5,}\b/gi },
  { id: 'cgnat-ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g },
];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function loadDenylist() {
  let text = process.env.KIM_DENYLIST ?? '';
  let file = process.env.KIM_DENYLIST_FILE;
  if (!file) {
    try { file = git(['config', '--get', 'kimbiseo.denylistFile']).trim(); } catch { file = ''; }
  }
  if (file && existsSync(file)) text += '\n' + readFileSync(file, 'utf8');
  return text.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter((s) => s && !s.startsWith('#'));
}

const deny = loadDenylist();
const findings = [];

function scanText(label, text) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (rule.allow && rule.allow(m[0])) continue;
        findings.push(`${label}:${i + 1}: ${rule.id}`);
      }
    }
    const lower = line.toLowerCase();
    deny.forEach((term, idx) => {
      if (lower.includes(term)) findings.push(`${label}:${i + 1}: denylist entry #${idx + 1}`);
    });
  });
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

const argv = process.argv.slice(2);
const mode = argv[0];

if (mode === '--tree') {
  const files = git(['ls-files', '--cached', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  for (const f of files) {
    if (f === 'package-lock.json' || f === 'LICENSE') continue;
    if (!existsSync(f)) continue;
    const buf = readFileSync(f);
    if (isBinary(buf)) continue;
    scanText(f, buf.toString('utf8'));
  }
} else if (mode === '--commits') {
  const range = argv[1];
  if (!range) { console.error('usage: --commits <range>'); process.exit(2); }
  const out = git(['log', '--format=%H%x1f%ae%x1f%ce%x1f%an%x1f%cn%x1f%B%x1e', range]);
  for (const rec of out.split('\x1e').map((s) => s.replace(/^\n/, '')).filter(Boolean)) {
    const [hash, ae, ce, an, cn, body] = rec.split('\x1f');
    const short = hash.slice(0, 8);
    if (!NOREPLY.test(ae)) findings.push(`commit ${short}: author email is not a noreply address`);
    if (!NOREPLY.test(ce)) findings.push(`commit ${short}: committer email is not a noreply address`);
    scanText(`commit ${short} message`, body ?? '');
    scanText(`commit ${short} author`, `${an}\n${cn}`);
  }
} else if (mode === '--history' || mode === '--history-from-baseline') {
  // `--history-from-baseline` scans only the commits after the fixed baseline in tools/public-gate-baseline.txt.
  // Why: the history before the baseline has known deny-list hits that cannot be removed without rewriting history
  // (and a commit that removes such a line is itself reported, because removed lines are scanned too).
  // Known debt: that older history must be cleaned up separately before the repository is made public.
  let range = argv[1];
  if (mode === '--history-from-baseline') {
    const baseline = readFileSync(new URL('./public-gate-baseline.txt', import.meta.url), 'utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(baseline)) { console.error('tools/public-gate-baseline.txt must hold one full commit hash'); process.exit(2); }
    range = `${baseline}..HEAD`;
  }
  if (!range) { console.error('usage: --history <range>'); process.exit(2); }
  const out = execFileSync('git', ['log', '-p', '--no-color', '--format=@@commit %H', range], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  for (const chunk of out.split(/^@@commit /m).filter(Boolean)) {
    const [head, ...rest] = chunk.split('\n');
    // The patch prefix (+, - or a space) is not part of the text: an added import line must not read as a mail address whose local part is the plus sign.
    scanText(`history ${head.slice(0, 8)}`, rest.map((l) => (/^[-+ ]/.test(l) ? l.slice(1) : l)).join('\n'));
  }
} else if (mode === '--message-file') {
  const file = argv[1];
  if (!file) { console.error('usage: --message-file <file>'); process.exit(2); }
  const msg = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n');
  scanText('commit message', msg);
  let email = process.env.GIT_AUTHOR_EMAIL;
  if (!email) { try { email = git(['config', '--get', 'user.email']).trim(); } catch { email = ''; } }
  if (!NOREPLY.test(email)) findings.push('author email is not a noreply address');
} else {
  console.error('usage: public-gate.mjs --tree | --commits <range> | --history <range> | --history-from-baseline | --message-file <file>');
  process.exit(2);
}

/**
 * The first remote whose URL is on a public code host, or null. One local `git remote -v`, no network:
 * the host decides, because whether a repository there is public cannot be known offline.
 */
function publicRemote() {
  let out = '';
  try { out = git(['remote', '-v']); } catch { return null; }
  const m = /^(\S+)\s+\S*(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\S*\s/im.exec(out);
  return m ? `${m[1]} (${m[2]})` : null;
}

function denylistOptional() {
  try { return git(['config', '--get', '--bool', 'kimbiseo.denylistOptional']).trim() === 'true'; } catch { return false; }
}

if (deny.length === 0) {
  if (process.env.CI) findings.push('private deny-list is empty in CI (set the KIM_DENYLIST secret); refusing to pass without it');
  else {
    // A clone or worktree without the list passed this check and pushed private terms to a public remote (2026-12-12).
    const remote = denylistOptional() ? null : publicRemote();
    if (remote) findings.push(`private deny-list is not loaded and the remote ${remote} is a public host; set \`git config kimbiseo.denylistFile <path>\` (or KIM_DENYLIST_FILE), or \`git config kimbiseo.denylistOptional true\` in a clone that never publishes`);
    else console.warn('warning: no private deny-list loaded; only the general rules were applied');
  }
}

if (findings.length) {
  console.error('public gate FAILED:');
  for (const f of findings) console.error('  ' + f);
  process.exit(1);
}
console.log(`public gate ok (${mode}, ${deny.length} private entries loaded)`);

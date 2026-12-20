// The one definition of what an edit of a project or a milestone may write (web-edit.md sections 1 and 3). The ledger commands `editProject` and `editMilestone`
// apply it; the CLI and the web page only send the change. Pure: no I/O.

/** A title is one line of 1 to 200 characters after trimming (the V36 rule, reused for projects and milestones). */
export const TITLE_MAX = 200;
export const TEXT_MAX = 8000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// Text keeps tab and the line breaks; every other control character is refused.
const TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;

/** The title after trimming, or the reason it is refused. */
export function checkTitle(raw: string): { ok: true; title: string } | { ok: false; error: string } {
  const title = raw.trim();
  if (title === '' || title.length > TITLE_MAX || CONTROL.test(title)) return { ok: false, error: `a title is one line of 1 to ${TITLE_MAX} characters` };
  return { ok: true, title };
}

/** A text of at most TEXT_MAX characters; null or empty clears it. */
export function checkText(raw: string, what: string): { ok: true; text: string } | { ok: false; error: string } {
  if (raw.length > TEXT_MAX || TEXT_CONTROL.test(raw)) return { ok: false, error: `${what} is at most ${TEXT_MAX} characters, without control characters` };
  return { ok: true, text: raw };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

/** The change `kim project set` and the web page make to a project's `goal` (roadmap-view.md 2): only these keys, every other key untouched; an error on a value that breaks the table. */
export interface GoalChange {
  group?: string | null;
  addTags?: string[];
  removeTags?: string[];
  rank?: number | null;
  /** `goal.text`; an empty text removes the key. */
  text?: string;
}

export function applyGoalChange(goal: Record<string, unknown>, c: GoalChange): { goal: Record<string, unknown> } | { error: string } {
  const next: Record<string, unknown> = { ...goal };
  if (c.text !== undefined) {
    const t = checkText(c.text, 'the text');
    if (!t.ok) return { error: t.error };
    if (t.text === '') delete next.text;
    else next.text = t.text;
  }
  if (c.group !== undefined) {
    const group = c.group === null ? null : c.group.trim();
    if (group === null) delete next.group;
    else if (group === '' || group === '-' || group.length > 40) return { error: '--group needs 1 to 40 characters, not "-" (or none)' };
    else next.group = group;
  }
  if (c.addTags !== undefined || c.removeTags !== undefined) {
    let tags = strings(next.tags);
    for (const raw of c.addTags ?? []) {
      const t = raw.trim();
      if (t === '' || t === '-' || t.length > 30) return { error: 'a tag needs 1 to 30 characters, not "-"' };
      if (!tags.includes(t)) tags.push(t);
    }
    const drop = (c.removeTags ?? []).map((t) => t.trim());
    tags = tags.filter((t) => !drop.includes(t));
    if (tags.length > 10) return { error: 'a project has at most 10 tags' };
    if (tags.length === 0) delete next.tags;
    else next.tags = tags;
  }
  if (c.rank !== undefined) {
    if (c.rank === null) delete next.order;
    else if (!Number.isInteger(c.rank)) return { error: '--rank needs a whole number (or none)' };
    else next.order = c.rank;
  }
  return { goal: next };
}

/** What a page or a command reads of a project before an edit: the values a later write compares with (`expect`). */
export function editableOfProject(p: { title: string; goal: unknown }): { title: string; text: string; group: string | null; rank: number | null } {
  const g = (p.goal !== null && typeof p.goal === 'object' && !Array.isArray(p.goal) ? p.goal : {}) as Record<string, unknown>;
  return { title: p.title, text: typeof g.text === 'string' ? g.text : '', group: typeof g.group === 'string' ? g.group : null, rank: typeof g.order === 'number' ? g.order : null };
}

/** The four keys of a milestone's `goal` that an edit may write. */
export const MILESTONE_TEXT_KEYS = ['title', 'goal', 'deliverable', 'success'] as const;
export type MilestoneTextKey = (typeof MILESTONE_TEXT_KEYS)[number];

/** The value of one text key as a page reads it: absent or not a string is the empty text. */
export function milestoneTextOf(goal: unknown, key: MilestoneTextKey): string {
  const g = (goal !== null && typeof goal === 'object' && !Array.isArray(goal) ? goal : {}) as Record<string, unknown>;
  return typeof g[key] === 'string' ? (g[key] as string) : '';
}

/** Applies the given text keys to a milestone's `goal`: the title as a title, the others as texts; an empty text other than the title removes the key (stored as null where it was null). */
export function applyMilestoneText(goal: Record<string, unknown>, set: Partial<Record<MilestoneTextKey, string>>): { goal: Record<string, unknown> } | { error: string; field: MilestoneTextKey } {
  const next: Record<string, unknown> = { ...goal };
  for (const key of MILESTONE_TEXT_KEYS) {
    const v = set[key];
    if (v === undefined) continue;
    if (key === 'title') {
      const t = checkTitle(v);
      if (!t.ok) return { error: t.error, field: key };
      next.title = t.title;
    } else {
      const t = checkText(v, `the ${key}`);
      if (!t.ok) return { error: t.error, field: key };
      next[key] = t.text === '' ? null : t.text;
    }
  }
  return { goal: next };
}

/** The tags of a project as an edit reads them: the strings of `goal.tags`, in stored order. */
export function tagsOfProject(goal: unknown): string[] {
  const g = (goal !== null && typeof goal === 'object' && !Array.isArray(goal) ? goal : {}) as Record<string, unknown>;
  return strings(g.tags);
}

/**
 * The columns a stale check reads (write-requests.md 4): a milestone's four texts are keys of its `goal` column; a project's title is a column and its text, group, rank and tags are
 * keys of `goal`. The conditional write that follows a check guards exactly these columns, so a compared value cannot change between the check and the write unseen.
 */
export const STALE_COLUMNS = { milestone: ['goal'], project: ['title', 'goal'] } as const;

/** What a caller of `editProject` or of a project write request saw: only the keys it names are compared. `tags` is the whole stored list. */
export interface ProjectExpect {
  title?: string;
  text?: string;
  group?: string | null;
  rank?: number | null;
  tags?: string[];
}

/**
 * The one stale rule of a project (edit and write request): for each key named in `expect`, the stored value when it differs. An empty result means nothing is stale.
 * `tags` is compared as the stored list, in order (the stored order is the order a reader saw).
 */
export function staleOfProject(p: { title: string; goal: unknown }, expect: ProjectExpect): Record<string, unknown> {
  const have = editableOfProject(p);
  const out: Record<string, unknown> = {};
  for (const k of ['title', 'text', 'group', 'rank'] as const) if (expect[k] !== undefined && expect[k] !== have[k]) out[k] = have[k];
  if (expect.tags !== undefined) {
    const tags = tagsOfProject(p.goal);
    if (JSON.stringify(expect.tags) !== JSON.stringify(tags)) out.tags = tags;
  }
  return out;
}

/** The one stale rule of a milestone (edit and write request): the stored text of each key named in `expect` when it differs. */
export function staleOfMilestone(goal: unknown, expect: Partial<Record<MilestoneTextKey, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of MILESTONE_TEXT_KEYS) {
    const want = expect[k];
    if (want !== undefined && want !== milestoneTextOf(goal, k)) out[k] = milestoneTextOf(goal, k);
  }
  return out;
}

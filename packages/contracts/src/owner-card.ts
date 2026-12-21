import { DecisionMeta, decisionFieldsMissing } from './decision.js';

// The owner card (docs/architecture/owner-card.md 2): what the owner needs to act in under a minute. A derived read model, never stored: each row has one source field, the CLI prints the
// rows and the web draws the same rows, so the web shows nothing the CLI lacks. Pure: no I/O.

export type OwnerCardRow = { key: string; label: string; text?: string; list?: string[] };
export type OwnerCard = { kind: 'decide' | 'review' | 'submit' | 'act' | 'spec'; rows: OwnerCardRow[]; answerWith: string[]; missing: string[] };

/** The card of a decision. `missing` names the required fields a row filed before them lacks; it is also the first row, so a weak card is visible at a glance. */
export function ownerCardOfDecision(id: string, meta: DecisionMeta): OwnerCard {
  const missing = decisionFieldsMissing(meta);
  const rows: OwnerCardRow[] = [];
  if (missing.length > 0) rows.push({ key: 'missing', label: 'Missing', text: missing.join(', ') });
  rows.push({ key: 'what', label: 'To decide', text: meta.question });
  if (meta.whyNow !== null) rows.push({ key: 'whyNow', label: 'Why now', text: meta.whyNow });
  if (meta.waitCost !== null) rows.push({ key: 'waitCost', label: 'If you wait', text: meta.waitCost });
  rows.push({ key: 'context', label: 'Background', text: meta.context });
  rows.push({
    key: 'options',
    label: 'Options',
    list: meta.options.map((o) => [`${o.id}. ${o.label}`, o.effect === null ? null : `then: ${o.effect}`, o.pros.length > 0 ? `pros: ${o.pros.join('; ')}` : null, o.cons.length > 0 ? `cons: ${o.cons.join('; ')}` : null].filter((x): x is string => x !== null).join(' | ')),
  });
  if (meta.recommend !== null && meta.recommendWhy !== null) rows.push({ key: 'recommend', label: 'Recommended', text: `${meta.recommend}: ${meta.recommendWhy}` });
  if (meta.evidence.length > 0) rows.push({ key: 'evidence', label: 'Evidence', list: meta.evidence.map((e) => `${e.label}: ${e.ref}`) });
  else if (meta.noEvidence !== null) rows.push({ key: 'evidence', label: 'Evidence', text: `none (${meta.noEvidence})` });
  rows.push({ key: 'undo', label: 'Undo', text: meta.reversible ? (meta.undo ?? '(not written)') : 'cannot be undone' });
  return { kind: 'decide', rows, answerWith: meta.options.map((o) => `${o.id}  kim decision decide ${id} ${o.id}   [button: ${o.id}. ${o.label}]`), missing };
}

import { DecisionMeta, ownerCardOfItem } from '@kimbiseo/contracts';
import type { ActionItem, CardAsk, CardSource, ledgerContract, OwnerCard } from '@kimbiseo/contracts';
import type { ContractClient } from '@kimbiseo/contracts';

/**
 * The owner cards of a list of action items (docs/architecture/owner-card.md 2). The card is derived: this reads the three sources a card needs
 * (the decision meta, the full question, the text of the result a review waits on) and hands them to the pure `ownerCardOfItem`. A source that cannot be
 * read is named in `failed` and the card lists what is missing; nothing is invented.
 */
type Ledger = ContractClient<typeof ledgerContract>;
export type CardReader = Pick<Ledger, 'artifactsList' | 'asks'> & Partial<Pick<Ledger, 'attention'>>;
/** The one read of a run: its result text is what a review waits on. Optional: a source without it leaves the review card with a `Missing: result` row. */
export interface RunReader {
  get(req: { runId: string }): Promise<{ result?: unknown } | null>;
  pendingLandings?(req: { taskId: string }): Promise<CardSource['landings']>;
}

export async function readOwnerCards(src: CardReader, items: readonly ActionItem[], failed: (source: string, message: string) => void = () => undefined, runs?: Partial<RunReader>): Promise<Map<string, OwnerCard>> {
  const out = new Map<string, OwnerCard>();
  const mine = items.filter((i) => i.origin.source === 'decision' || i.origin.source === 'ask' || i.origin.source === 'change');
  if (mine.length === 0) return out;
  const fail = (what: string, e: unknown): void => failed(what, e instanceof Error ? e.message : String(e));
  const decisions = new Map<string, DecisionMeta>();
  if (mine.some((i) => i.origin.source === 'decision')) {
    try {
      for (const a of await src.artifactsList({ kind: 'decision', limit: 1000 })) {
        const m = DecisionMeta.safeParse(a.meta);
        if (m.success) decisions.set(a.id, m.data);
      }
    } catch (e) {
      fail('ledger.decisions', e);
    }
  }
  const asks = new Map<string, CardAsk>();
  const subjects = new Map<string, string>();
  if (mine.some((i) => i.origin.source === 'ask')) {
    try {
      for (const a of await src.asks({ status: 'open', limit: 1000 })) {
        subjects.set(a.id, a.subject);
        asks.set(a.id, { id: a.id, kind: a.kind, question: a.question, options: a.options, recommend: a.recommend, createdAt: a.createdAt, items: a.items });
      }
    } catch (e) {
      fail('ledger.asks', e);
    }
  }
  for (const i of mine) {
    const src_: CardSource = {};
    const o = i.origin;
    if (o.source === 'decision') src_.decision = decisions.get(o.decisionId) ?? null;
    if (o.source === 'ask') {
      src_.ask = asks.get(o.askId) ?? null;
      // The review question names its run (`result-review:<runId>`); the result text is the result of that run.
      // What each option is called and does comes from the workflow (`ledger.attention`), the one source of those words.
      if (i.taskId !== null && src.attention) {
        try {
          const it = (await src.attention({ taskId: i.taskId })).items.find((x) => x.askId === o.askId);
          if (it) src_.optionTexts = it.options.map((x) => ({ id: x.id, label: x.label, consequence: x.consequence, consequenceKey: x.consequenceKey, consequenceVals: x.consequenceVals }));
        } catch (e) {
          fail('ledger.attention', e);
        }
      }
      const runId = /^result-review:(.+)$/.exec(String(subjects.get(o.askId) ?? ''))?.[1];
      if (i.kind === 'review' && runId !== undefined && runs?.get) {
        try {
          const r = (await runs.get({ runId }))?.result as { text?: unknown } | undefined;
          src_.resultText = typeof r?.text === 'string' ? r.text : null;
        } catch (e) {
          fail('sessions.get', e);
        }
      }
      if (i.kind === 'review' && i.taskId !== null && runs?.pendingLandings) {
        try {
          src_.landings = (await runs.pendingLandings({ taskId: i.taskId })) ?? [];
        } catch (e) {
          fail('sessions.pendingLandings', e);
        }
      }
    }
    const card = ownerCardOfItem(i as never, src_);
    if (card) out.set(i.id, card);
  }
  return out;
}

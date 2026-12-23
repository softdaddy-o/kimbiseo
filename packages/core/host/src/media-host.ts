// The media of a running host (docs/architecture/media.md): the settings in use and the service over the configured store.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigProblem, MediaConfig, MediaMeta, MediaStore, MediaStoreLookup } from '@kimbiseo/contracts';
import { createMediaService } from '@kimbiseo/media';
import type { MediaLedger, MediaService, MediaWarning } from '@kimbiseo/media';
import { readMediaConfig } from './config.js';
import { openMediaStore } from './media-store.js';

export type OpenedMedia = { ok: true; service: MediaService; store: MediaStore } | { ok: false; problem: string };

/** What the health signals of media read (media.md 5). */
export interface MediaHealth {
  usedBytes: number;
  capBytes: number;
  outsideBytes: number;
  /** When the store stopped answering, as first seen by this process; null while it answers. */
  storeDownSince: string | null;
  /** Objects something outside KimBiseo removed, in the last seven days. */
  lost: Array<{ artifactId: string; taskId: string; at: string }>;
}

const LOST_WINDOW_MS = 7 * 24 * 60 * 60_000;

export interface MediaHost {
  health(): Promise<MediaHealth>;
  /** The settings in use, after `media.json` was looked at again. */
  config(): MediaConfig;
  /** Looks at `media.json` again. A change that fails its checks leaves the settings in use and is told once. */
  refresh(): void;
  /** Why the file as it is now is not in use; null when it is. */
  configProblem(): string | null;
  /** The service over the configured store. A store that cannot be opened is an answer, never a throw; the next call tries again. */
  open(): Promise<OpenedMedia>;
}

export interface MediaHostDeps {
  home: string;
  configDir: string;
  /** What the start read and checked. */
  initial: MediaConfig;
  stores: MediaStoreLookup;
  ledger: MediaLedger;
  onRejected(file: string, problem: string): void;
  onWarning(w: MediaWarning | { code: 'media.open'; message: string }): void;
}

export function createMediaHost(d: MediaHostDeps): MediaHost {
  const file = join(d.configDir, 'media.json');
  let current = d.initial;
  let problem: string | null = null;
  /** The content that was judged last: a file is judged, and a bad one told, once per change. */
  let judged: string | null | undefined;
  /** One service for each store setting, so the uploads it is running stay known to it. */
  const opened = new Map<string, Promise<OpenedMedia>>();
  /** A store that stays shut is told once, not at each use. */
  let toldOpen: string | null = null;

  function refresh(): void {
    let text: string | null;
    try {
      text = existsSync(file) ? readFileSync(file, 'utf8') : null;
    } catch (e) {
      text = `unreadable: ${(e as Error).message}`;
    }
    if (text === judged) return;
    judged = text;
    const problems: ConfigProblem[] = [];
    let next: MediaConfig | undefined;
    try {
      next = readMediaConfig(d.configDir, problems);
    } catch (e) {
      problems.push({ file, field: '', reason: (e as Error).message });
    }
    if (next && problems.length === 0) {
      current = next;
      problem = null;
      return;
    }
    problem = problems.map((p) => (p.field ? `${p.field}: ${p.reason}` : p.reason)).join('; ');
    d.onRejected(file, problem);
  }

  const config = (): MediaConfig => {
    refresh();
    return current;
  };

  function open(): Promise<OpenedMedia> {
    const settings = config().store;
    const key = JSON.stringify(settings);
    let found = opened.get(key);
    if (!found) {
      found = openMediaStore(d.home, d.stores, current).then(
        (store): OpenedMedia => (toldOpen = null, { ok: true, store, service: createMediaService({ ledger: d.ledger, store, config, onWarning: d.onWarning }) }),
        (e: unknown): OpenedMedia => {
          opened.delete(key);
          const message = e instanceof Error ? e.message : String(e);
          if (message !== toldOpen) d.onWarning({ code: 'media.open', message });
          toldOpen = message;
          return { ok: false, problem: message };
        },
      );
      opened.set(key, found);
    }
    return found;
  }

  let downSince: string | null = null;
  async function health(): Promise<MediaHealth> {
    const found = await open();
    const settings = config();
    const status = found.ok ? await found.service.usage({ quiet: true }) : { ...(await d.ledger.mediaStatus({ store: settings.store.id, capBytes: settings.capBytes, storeUsage: null })), storeReachable: false };
    downSince = status.storeReachable ? null : (downSince ?? new Date().toISOString());
    const rows = await d.ledger.mediaRows({ states: ['evicted'] });
    const lost = rows.flatMap((r) => {
      const m = r.meta as MediaMeta;
      return m.lost === true && m.evictedAt !== undefined && Date.now() - Date.parse(m.evictedAt) < LOST_WINDOW_MS ? [{ artifactId: r.id, taskId: r.taskId ?? '', at: m.evictedAt }] : [];
    });
    return { usedBytes: status.usedBytes, capBytes: status.capBytes, outsideBytes: status.outsideBytes, storeDownSince: downSince, lost };
  }

  return {
    health,
    config,
    refresh,
    configProblem: () => {
      refresh();
      return problem;
    },
    open,
  };
}

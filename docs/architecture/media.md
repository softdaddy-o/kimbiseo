# Media on tasks: video and large files, a store behind an interface, a size cap

Status: design (no code yet). Task: the media design task of the roadmap. Related: `reports.md` section 7 (documents on a task), `packs.md` (how an outer function is installed), `core.md` 4.12 (plugin slots).

## Executive Summary

- Goal: a task can carry a screen recording (or any large picture or clip) that the owner opens from the CLI and the web page, without a path on the writer's disk, and the disk it uses stays bounded.
- Why now: `kim report attach` takes only `.md`, `.txt` and `.html`, at most 500,000 bytes (html 5,000,000), and the body travels as one JSON string. A video cannot be attached, and a recording that a worker already made today (in the owner's own session, with their own tools) has nowhere to go.
- Scope: (1) what KimBiseo gives a new installation for capturing, (2) where the bytes live and the rule that bounds them, (3) the interface that lets the place be a folder, a network share or a cloud bucket. Out of scope: transcoding, thumbnails made by a server, streaming of a live capture, per-viewer permissions.
- Impact: one new artifact kind (`media`), one plugin slot (`media-store`) with one built-in implementation (`local-fs`), one config file, one streaming upload and one range download on the server, two CLI commands, a viewer in the task page. No change to `report` artifacts.
- Risk: a large upload through the same server that serves the web page (memory, time); a cap that deletes something the owner still needs; a cloud store whose credentials leak into the repository. Each has a rule below.

## 1. Defect and what exists

| Fact (checked 12-22) | Where |
|---|---|
| A report is one file under `<home>/reports/<task>/<name>` plus one artifact of kind `report` (`path = report:<task>/<name>`, `hash`, `meta`) | `packages/core/reports/src/attached.ts` |
| Allowed formats `md`, `txt`, `html`; 500,000 bytes (html 5,000,000); content must be UTF-8 text; the http body of `reportAttach` is at most the html limit as escapes | `reports.md` 7 |
| There is no interface between the report code and the file system: the folder is written directly | `attached.ts` |
| The rendered documents (`kim.doc/1`) are an abstraction of the text a reader sees, not of where bytes live | `packages/contracts/src/doc.ts` |

So "a store behind an interface, as the documents were abstracted" is new work, not a copy: this design adds the interface for media only, and leaves reports on their folder (a later move of reports onto the same interface is possible and not needed here).

## 2. Schema

### 2.1 The artifact (the one record of a clip)

One new value of `ArtifactKind`: `media`. A clip is one stored object plus one artifact that names it; nothing else is stored (single source). The link, the poster and the text a reader sees are derived.

| Field | Value |
|---|---|
| `kind` | `media` |
| `path` | `media:<store>/<key>`; `<store>` is the configured store id (`local`, `bucket-1`), `<key>` is `<task>/<sha256 first 16>-<safe name>` |
| `hash` | sha256 of the bytes (hex) |
| `meta` | `{ title, name, mime, bytes, by, capturedBy, durationSec?, width?, height?, state, pinned, evictedAt? }` |
| `meta.state` | `pending`, `stored`, `evicting`, `evicted`, `deleted` (section 4) |
| `meta.pinned` | boolean, default false; a pinned object is never evicted |
| `meta.capturedBy` | the skill or tool that made it (`capture-basic`, `unreal-capture`, `person`), free text of at most 64 characters, for the owner to see |

Allowed content (checked on the bytes, not on the extension): `video/mp4`, `video/webm`, `image/gif`, `image/png`, `image/jpeg`, `image/webp`. Not allowed: `image/svg+xml` and `text/html` (they can run script; documents go through `report`), any archive, any executable. The type is read from the first bytes (the container signature); a name whose extension disagrees with the bytes is refused (`type-mismatch`).

### 2.2 The store interface (slot `media-store`)

A plugin of the new slot `media-store` implements this. The core never opens a path of a store; it calls the interface.

```ts
interface MediaStore {
  id: string;                                   // the configured store id
  capabilities: { range: boolean; signedUrl: boolean; maxObjectBytes: number | null };
  put(key: string, body: AsyncIterable<Uint8Array>, info: { bytes: number; mime: string }): Promise<{ bytes: number; hash: string }>;
  open(key: string, range?: { start: number; end: number }): Promise<{ body: AsyncIterable<Uint8Array>; bytes: number }>;
  stat(key: string): Promise<{ bytes: number } | null>;
  delete(key: string): Promise<boolean>;        // true when the object is gone (also when it was not there)
  usage(): Promise<{ bytes: number }>;          // committed objects under this installation's prefix (temporary parts are not counted)
  sweepTemp(olderThanSeconds: number): Promise<number>; // deletes temporary parts older than this; answers how many
  signedUrl?(key: string, seconds: number): Promise<string>; // only when `capabilities.signedUrl`
}
```

`local-fs` rules: `options.dir` is resolved to a real path at start and must be an existing directory that KimBiseo may write; every key is joined to it and the result must stay inside it after resolving (a key with `..`, a drive, a separator other than `/`, or a link that leaves the folder is refused, and a file that is a link is never opened). Opening is done without following links: every component is checked with `lstat`, the file is opened with `O_NOFOLLOW` where the platform has it (on Windows a reparse point is refused), and after the open the descriptor must be a regular file with one link whose real path is inside the prefix; delete does the same checks on the path first. Any failure answers `unsafe-path` and nothing is read or deleted. The prefix directory is created by KimBiseo for its own user only; a process that can already write inside it is outside the threat model (it could change the stored bytes as well), and the hash check of the commit and of a read (`hashOk`, as for reports) shows a changed object; only objects below `<dir>/<installation id>/` are read, written or counted, so a shared folder holds other things safely; permissions are those of the server user.

Rules of the interface: `put` hashes while it writes and answers the hash and size it saw; it writes under a temporary name `<key>.part-<upload id>` and moves the object into place only when the stream ended (so an interrupted upload leaves no object under `key`); a temporary part belongs to a `pending` row, which already counts its announced bytes toward the cap, and an orphan part (a crash before the move) is removed by `sweepTemp`; `delete` is idempotent; the key is the only identity (no listing by prefix is needed, the artifacts are the list). A store that cannot do ranges (`range: false`) is served whole.

Built-in: `local-fs` (a folder, `options.dir`, default `<home>/media`). Later implementations (S3-compatible bucket, a share) are plugins and change nothing else. Their credentials are secret names (the `secrets` slot), never values in the config file.

### 2.3 The config (`config/media.json`)

| Key | Meaning | Default |
|---|---|---|
| `schemaVersion` | 1 | |
| `store` | `{ plugin, id, options }`; `plugin` is a `media-store` plugin id | `{ plugin: 'local-fs', id: 'local', options: {} }` |
| `capBytes` | the most the store may hold in all (the owner's "total size") | 10 GiB |
| `maxFileBytes` | the most one clip may be | 1 GiB (and never more than `capBytes`/2) |
| `headroomBytes` | an eviction frees this much below the cap so it does not run on every attach | 5% of `capBytes` |
| `evict` | `oldest-first` (the only value now) or `off` (refuse instead, section 4) | `oldest-first` |
| `maxAgeDays` | optional; an object older than this and not pinned is evicted by the daily sweep even under the cap | none |

The file follows `core.md` 4.7 and nothing different: a missing file means the defaults; a file that fails validation stops the server at start and prints the file, field and reason; while the server runs, a change is re-read by the file watcher, and a change that fails validation keeps the previous settings and raises a `failure` event and a health warning. A secret is only ever a name.

## 3. Capture: what a new installation gets

Decision: KimBiseo ships **no recorder and no required tool**. It ships the **contract** a capture skill follows, and one optional pack.

1. The contract: a capture skill is any procedure that produces a file of an allowed type and then runs `kim media attach <task> <file> --title <t> --by <skill>`. KimBiseo does not know how the file was made. A skill that records Unreal, a browser, a phone or a screen follows the same two steps, so the owner's existing skills keep working unchanged: the only new thing they call is `kim media attach`.
2. The default for a new user: the pack `capture-basic` (optional, `kim pack add`; not installed by default) holds one skill, "record the screen or one window for N seconds", using `ffmpeg` when the machine has it, and says clearly when it does not. It makes `mp4` (h264) and attaches it. It is generic screen capture; it knows nothing about a game or an editor. Without `ffmpeg` the skill stops before recording, prints `ffmpeg-missing` and how to install it, exits non-zero and attaches nothing. Install path: `kim pack add <source of capture-basic>` like any pack (`packs.md`); a pack never changes the user's own skills.
3. Professional tools (Unreal, Blender, a game build) are the user's own skills. The extension point is the contract in (1) plus `meta.capturedBy`; the docs name it and nothing else is needed.

Why not ship a recorder in the core: a recorder is platform code (Windows, macOS, a headless server) that changes with each OS, and the owner already has better ones; the contract keeps the core small and the pack replaceable.

## 4. Retention: bounded disk, oldest first

State of a media artifact (`meta.state`) and who changes it. The ledger is the single point of serialization: every row below that changes `used` is one ledger transaction, so two uploads can never both be admitted on the same free bytes.

| From | To | Event | Who | Condition |
|---|---|---|---|---|
| none | `pending` | `media.reserve` | server (on upload start) | one ledger transaction: task exists; type allowed; `bytes <= maxFileBytes`; the eviction plan (below) is computed and its victims are marked `evicting` in the same transaction; then `used - (bytes of the victims) + bytes <= capBytes`, else nothing is written and the answer is `store-full`; the `pending` row is inserted |
| `pending` | `stored` | `media.commit` | server (on upload end) | the server compares the hash and size that `put` returned with those the client announced (`X-Content-SHA256`, `Content-Length`); equal: the row becomes `stored` and `hash` is set, in one ledger step |
| `pending` | (row removed) | `media.abort` | server | the upload failed, or the compare differs (the object is deleted by key first, then the row removed in one ledger step), or the reaper found the row older than 1 hour |
| `stored` | `evicting` | `media.evict` | server (cap or age rule; also done inside `media.reserve`) | not pinned, not protected |
| `evicting` | `evicted` | `media.evicted` | server | the store deleted the object (delete is idempotent); the artifact stays as a record: `evictedAt` set, `hash`, `bytes`, `title` kept |
| `stored` | `deleted` | `media.delete` | owner or coordinator | `kim media delete <artifact>`; same order as eviction: mark, delete the object, record |
| `stored` | `stored` | `media.pin` / `media.unpin` | owner or coordinator | sets `meta.pinned`; refused on `evicting` (`being-removed`) |
| `evicted`, `deleted` | none | no way back | | a new attach of the same bytes makes a new artifact |

**Order of the physical writes.** After `media.reserve` the server deletes the victims' objects one at a time, and each victim becomes `evicted` in its own ledger step right after its delete (a deleted object is never written back as `stored`: it was chosen by the policy and it is gone). Only when every victim is `evicted` does the upload start, so the bytes on the store never exceed the cap by the new object. If a delete fails, the new upload's reservation is cancelled in one ledger step (its `pending` row removed) and the answer is `store-unavailable` naming the object; the victims not yet deleted stay `evicting` and recovery retries their delete. So a failure can free more than it needed, never less, and the ledger never says `stored` for an object that is not there.

**Crash recovery.** The order is always: mark in the ledger, act on the store, record in the ledger. At server start and in the daily sweep: `sweepTemp(3600)` deletes the temporary parts of uploads that are no longer running (an hour is longer than the longest upload the transport allows); every `evicting` row has its object deleted (idempotent) and becomes `evicted`; every `pending` row older than 1 hour has its object deleted by key and is removed; a `stored` row whose object `stat` says is missing becomes `evicted` with `meta.lost = true` and a health warning (`media.lost`), because something outside KimBiseo removed it.

**As built (first slice).**
- A removed `pending` row is the state `aborted`: the storage contract has no row delete. No reader is shown it.
- A row in `evicting` carries `meta.removal` (`evict` or `delete`), so recovery ends it as `evicted` or `deleted`.
- A reserve whose key, or whose bytes on the same task, are still `evicting` is refused `being-removed`: the retried delete would take the new object.
- Used bytes are the ledger sum plus what `usage()` holds beyond the committed objects. The larger of the two sums alone would not count outside bytes while an upload is pending.
- The sweep does not evict for the cap when outside bytes alone fill it.
- `local-fs` answers `store-unavailable`, not "missing", when the folder of the installation is not there, so an unmounted or replaced folder never marks clips lost.

**Used bytes** = the sum of `meta.bytes` over artifacts in state `pending`, `stored` or `evicting` (an object counts until the store confirmed the delete), taken as the larger of that sum and the store's `usage()` when `usage()` was read in the last hour. So bytes written into the folder from outside count toward the cap and cannot make the bound false; a difference over 1% also raises the health warning `media.drift`. KimBiseo never deletes a file it did not register: when outside bytes fill the cap, an upload is refused with `store-full` and the reason says how many bytes are outside (`usage()` minus the ledger sum), so the owner clears them; evicting registered media cannot fix that and is not attempted for it.

**Eviction order** (oldest first): the unpinned `stored` artifacts by `registeredAt`, oldest first, skipping any that is protected: the media of a task that is not `done`, the media named by an open decision or an open review, and anything attached in the last 24 hours. It deletes until `used <= capBytes - headroomBytes`. If protected media alone exceed the cap, the new upload is refused with `store-full` and the reason names the largest holders (no silent deletion of something in use). `evict: off` makes every over-cap upload refuse instead.

**What the reader sees after eviction.** The task page and `kim media list` still show the row: title, size, time, and "removed to save space on <date>"; the player is replaced by that sentence. Nothing is a broken link.

**Fail-open and fail-visible.** If the store is unreachable at upload: refuse (`store-unavailable`), nothing is registered. If it is unreachable at eviction or at the sweep: the sweep stops, health `media.store` goes yellow then red; no state changes. A crash between `put` and `commit` leaves a `pending` row with an object, which the reaper settles: the object is deleted by key, then the row removed.

## 5. Transport, commands and the page

- **Duplicate and the race of two uploads of one file.** One rule, decided inside the `media.reserve` ledger transaction with the announced hash: an artifact of the same task and hash in state `stored` answers `duplicate` with that artifact (nothing is reserved or stored); one in state `pending` answers 409 `upload-in-progress` with its id (nothing is reserved); otherwise the reservation is made. The second uploader retries after the first ended: if the first committed it gets `duplicate`, if it aborted the retry reserves normally. The transaction is the only place the rule is decided, so exactly one of two simultaneous uploads is admitted. An `evicted` or `deleted` artifact of the same hash does not count: the new attach makes a new artifact.
- `POST /media?task=<id>&name=<n>&title=<t>&by=<s>` streams the body (no JSON, no base64), with `Content-Length` and `X-Content-SHA256` set by the client; the server never holds more than one chunk. Both headers are required: a missing hash answers 400 `hash-required`, a chunked body or a missing length 411 `length-required`, a length over `maxFileBytes` 413 `too-large` before any byte is read. Because the hash is announced, the duplicate check and `media.reserve` use it at the start, so two uploads of the same file cannot both reserve space or evict; the compare at commit still proves the bytes. It is subject to the same token and address checks as other calls. The 1 MiB limit of other calls is unchanged; this one route has `maxFileBytes`.
- `GET /media/<task>/<artifact>` serves the object with `Accept-Ranges` when the store has `range`. It needs a signed address (the same scheme as `/frame-ticket`), because a `<video>` element cannot send the token header. `POST /media-ticket` (token required) takes `{task, artifact}`, checks that the artifact exists, belongs to that task, has kind `media` and state `stored`, and answers `/media/<task>/<artifact>?e=<end time>&s=<signature>`; the signature is an HMAC over `task`, `artifact`, the store key and the end time, with a key made when the server starts, so an address works for ten minutes, only for that one object, and stops at a restart. The address is a bearer credential in a query string, so: every response of the route and the task page carry `Referrer-Policy: no-referrer` and `Cache-Control: private, no-store`; the server's access log writes the route without its query; the page asks for a new address each time a player is opened and never puts one in a link that can be copied; an address names one object and cannot be used for another route. `GET` checks the signature, then reads the artifact again: a state other than `stored` answers 410 (the page shows the "removed to save space" sentence), a task that does not own the artifact answers 404, and the key is taken from the artifact, never from the address. Headers: `Content-Type` from `meta.mime`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Content-Disposition: inline` for video and images, on every response of the route, a `206` range answer included (the headers are set once, before the status is chosen). The server streams every object itself: the page allows media only from its own origin, so a redirect to the address of a store (`signedUrl`, not used yet) would not play there.
- The task page lists media (title, kind, size, time, `capturedBy`) beside the reports; a video opens in a player in the page (`media-src 'self'`; no autoplay); an image opens inline. The page changes no state; pin and delete are CLI actions in this version.
- CLI: `kim media attach <task> <file...> [--title <t>] [--by <skill>]`, `kim media list <task> [--json]`, `kim media pin|unpin|delete <artifact>`, `kim media usage` (used, cap, free, the five largest, the evictable total). Exit 2 on refusal, with the reason code. `kim submit ... --media <file>` (repeatable) attaches first, like `--report`: if one cannot be attached nothing is submitted; a submit that the ledger refuses after the attach leaves the media attached (attaching the same bytes again is a duplicate answer, harmless, and the cap rules still bound it).
- Health: `media.used_pct` (yellow 80, red 95), `media.store` (reachable), `media.drift`.

**As built (second slice).**

- The server never opens a path a caller names: a caller could then have it read a file the caller may not read. With a server running, `kim media attach` opens the file itself and sends it over the local socket with `server.mediaUploadStart` and `server.mediaUploadChunk` (512 KiB a chunk); an upload silent for a minute is given up. `server.mediaDelete` and `server.mediaUsage` sit beside them; `list`, `pin` and `unpin` are ledger calls.
- At most four uploads run at once, socket and HTTP together (`busy`). A refused HTTP upload is answered at once; at most 1 MiB more, for at most 2 seconds, is read before the connection closes.
- `delete`, `pin` and `unpin` need a proven owner or coordinator, as other owner-only acts do: with a server, a command without a credential is `unknown` and is refused.
- There is no general file watcher yet. `media.json` is looked at again before each use of the media and at each health evaluation; a refused change is traced as `server.config.rejected` and shown by the signal `server.media_config`.
- The media is swept at the start of the server and every 24 hours.
- A video plays in a page. Its signed address opened by itself in Chromium does not play: the policy `default-src 'none'; sandbox` also binds the player document the browser makes for it. An image opens both ways.
- The task page is described under the third slice below.

**As built (third slice).**

- The task page lists the media of a task in its own box below the task. A row is drawn once and left in place while nothing of it changes, so the refresh of the page never restarts a player. A player is made when "Play" or "Show" is pressed; a player that fails asks once for a new address and goes on from where it was.
- "Download" asks for an address when it is pressed, uses it at once and keeps no link in the page.
- The page is served with `img-src data: 'self'; media-src 'self'` and `Cache-Control: private, no-store`.
- Health signals: `media.used_pct` (yellow 80, red 95 percent), `media.store` (yellow as soon as the store does not answer, red after an hour), `media.drift` (yellow over 1 percent), `media.lost` (objects removed from outside in the last seven days).
- The pack `capture-basic` gives `kim capture-basic record <task> [--seconds] [--window] [--title]`. One window can be recorded on Windows only. A pack command now finds the command line in `KIM_CLI`.
- `kim export --since` names the media it leaves out as `omitted: media`.

## 6. What the implementation changes in the contracts

| Place | Change | Version effect |
|---|---|---|
| `ArtifactKind` (`packages/contracts/src/modules/ledger.ts`) and the stored enum of the `artifacts.kind` field (`packages/core/ledger/src/model.ts`) | add `media` | ledger contract minor version up; ledger schema migration (the stored enum changes; old rows are unaffected) |
| `PluginSlot` (`packages/contracts/src/plugin.ts`) and the per-slot manifest schema | add `media-store`; manifest `{ capabilities: { range, signedUrl, maxObjectBytes } }`; conformance bundle `conformance/media-store` | plugin API version unchanged (a new slot is additive) |
| `config/media.json` loader (`packages/core/host/src/config.ts`) | the file of section 2.3 | none |
| Server routes `POST /media`, `GET /media/<task>/<artifact>`, `POST /media-ticket` | new; the body limit exception is this route only | server contract minor version up |
| `portable-task.ts` (`kind: result, report, evidence`) | media is not exported in a portable task in this version (the file is not carried); the export lists it as `omitted: media` | none |
| Trace names | `media.reserve`, `media.commit`, `media.abort`, `media.evict`, `media.evicted`, `media.delete`, `media.pin` | the trace name list in `trace.ts` |
| Health | `media.used_pct`, `media.store`, `media.drift`, `media.lost` | signal count in the health test |

## 7. Tests the implementation must have

Schema and table: every row of the transition table (allowed and refused), the type sniff (a renamed svg, a renamed archive, an mp4 renamed to png), `store-full` with protected media, eviction order and protection, restart in the middle of an upload (reaper), a duplicate attach, an evicted row rendering. Races and failures: two simultaneous uploads of one file (one admitted, one `upload-in-progress`); a delete that fails after some victims were deleted (the victims stay `evicted`, the new upload's row is removed, the rest stay `evicting` and are retried); outside bytes changing while a reserve runs; every media response in a real browser engine for a video and an image under the sandboxed policy (playback works, a range request keeps the headers). Store interface: one conformance suite that every `media-store` plugin passes (put/hash/size mismatch, idempotent delete, range, no object under the key after an interrupted put), run against `local-fs` and a fake. Transport: a 1 GiB upload does not raise the server's memory beyond a chunk; the signed address expires; range requests. Config: a missing file gives the defaults; a bad file at start stops the server with the key named; a bad change while running keeps the previous settings and raises the failure event and the health warning.

## Non-Obvious Decisions

1. **Reports stay as they are.** Moving them onto the store would be a second change with its own migration; the media store is designed so that it could take them later (the artifact carries `store` and `key` in its path), but nothing here depends on it.
2. **The ledger holds the record, the store holds only bytes.** Used bytes, the list, the order of eviction and the "removed" message all come from artifacts. A store never needs a listing, so a bucket with no listing permission works.
3. **Eviction keeps a tombstone.** Deleting the artifact would leave a task thread that says "attached a clip" with nothing behind it. A kept record says what was there and why it is gone.
4. **Oldest-first is by registration time, with protection.** Plain oldest-first can delete the clip of an open review the owner has not opened yet; the protected set (not-done tasks, open decisions and reviews, the last 24 hours) is what makes the rule safe. When protection alone fills the cap the answer is a refusal that names the holders, not a deletion.
5. **No recorder in the core.** The contract is two steps (make a file, run `kim media attach`); the optional pack covers the new user, and the owner's professional skills need no change.
6. **Type from the bytes, not the name.** The page shows these objects next to the owner's token; an svg or html object that came in as a "video" would run script. The sniff and the response headers (`nosniff`, a sandboxed policy) are two independent barriers.
7. **Store credentials are secret names.** A cloud plugin reads its key through the `secrets` slot; `config/media.json` holds only names, so the file can be backed up and shown.
8. **Open (decided later, not blocking):** a per-project cap, a second store tier (cold storage before deletion), thumbnails, and a web action to pin. They fit the same schema (a new `meta` key, a new store id).

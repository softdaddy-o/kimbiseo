# Caller identity (ID1)

Status: direction approved by the owner (2026-12-11). ID1a, ID1b, ID1c and ID1d are implemented; ID1e (reviewedBy) follows.

## Executive summary

- Goal: every ledger and grant record names who really called. Today the caller writes the name itself: `kim chat --task` writes `by: "user"` for everyone, and `reviewedBy`, `actor` and the grant `--session` are free strings.
- Change: the server derives the caller (the principal) from the credential of the connection and passes it to the handler. A handler writes the principal, never a name from the request body.
- Scope: transports (socket, http, inproc), the `Transport.call` and `Handlers` signatures, a credential store in the host, the write ops of `ledger` and `resources`, worker run tokens in `sessions`, and `kim auth` commands.
- Limit: every agent runs as the same operating system user as the owner. A file the owner's CLI can read, an agent can read. This design makes a wrong name an explicit act (reading another principal's credential) instead of the default. Real separation needs the per-worker home of WC2.
- Estimate: about 2.5 days in four review units.

## Non-obvious decisions

- The shared token in `server.json` stays, but it no longer means "the owner". A connection that uses it is a `declared` principal: the session id it names is recorded, marked as not proven.
- Fail open for recording, fail closed for permissions. An unknown caller is recorded as `unknown` and its write goes through. An act that only the owner or a coordinator may do (reopen a closed change list, judge intent, issue a credential) needs a proven principal.
- A request body that names a different caller is not refused. The principal wins, and the difference is recorded as an `identity.claim.overridden` event, so old scripts keep working and the record stays true.

## Principal: schema

A principal is computed per connection by the server. It is never stored apart from the records it signs.

| Field | Values | Set by |
|---|---|---|
| `kind` | `user`, `coordinator`, `session`, `declared`, `worker`, `unknown`, `system` | the transport, from the credential |
| `id` | `user`: `owner`. `coordinator`, `session`, `declared`: the session GUID (36-character UUID). `worker`: the run id. `unknown`: none. `system`: `dispatcher`, `judgment`, `ledger`, `tracker:<id>` | the credential record, or the handshake for `declared` |
| `credentialId` | the id of the credential row; null for `declared`, `unknown`, `system` | the transport |

The stored form in `by`, `actor`, `reviewedBy`, `meta.by` and the grant `holder` is one string:
`user`, `coordinator:<guid>`, `session:<guid>`, `declared:<guid>`, `worker:<runId>`, `unknown`, or the existing system names.
The ledger's `ActorClass` (`core/ledger/src/model.ts`) gains `coordinator`, `session`, `declared`, `worker` and `unknown`. Event rules (`EVENT_ACTORS`) that allow `user` keep allowing only `user`.

## Credential: schema

A new host table `credentials`. Only the hash of a token is stored.

| Field | Type | Range |
|---|---|---|
| `id` | text | ULID |
| `tokenHash` | text | sha256 hex of the token; the token is 32 random bytes, shown once |
| `kind` | text | `user`, `coordinator`, `session`, `worker` |
| `subject` | text | `owner`, a session GUID, or a run id |
| `issuedBy` | text | the stored principal string of the issuer |
| `issuedAt`, `expiresAt`, `revokedAt` | ISO UTC | `expiresAt` null means no expiry; `revokedAt` null means live |

## Credential: transitions

| From | To | When | Who | Check in code |
|---|---|---|---|---|
| none | live `user` | server start | the server, from `KIM_HTTP_TOKEN` (the web sign-in token) and from `kim auth user --issue` | the issuing call runs with a `user` principal, or with no server and an interactive terminal |
| none | live `coordinator` | `kim auth issue --kind coordinator --session <guid>` | `user` | principal kind is `user` |
| none | live `session` | `kim auth issue --kind session --session <guid> [--ttl]` | `user` or `coordinator` | principal kind is `user` or `coordinator` |
| none | live `worker` | a run starts (`sessions` launch) | the server (`system`) | one per run (a re-request of a run replaces it); `KIM_TOKEN` and `KIM_RUN_ID` in the agent's environment only |
| live | revoked | `kim auth revoke <id>` | `user`, or the issuer | principal is `user` or equals `issuedBy` |
| live `worker` | revoked | the run ends (finished, failed, timed out, cancelled) or is marked `lost`; at server start, a worker credential whose run is not live | the server | automatic |
| live | expired | `expiresAt` has passed | none (read time) | checked on every handshake |

## Handshake and transport

- Socket: the first line becomes `{auth, token?, session?}`. `auth` is the shared `server.json` token as today. `token` is an optional credential token (from `KIM_TOKEN`). `session` is an optional declared GUID (from `KIM_SESSION_ID` or `--session`).
  - A live `token` gives that credential's principal.
  - Without `token`, a `session` gives `declared:<guid>`; without both, `unknown`.
  - A `token` that is unknown, revoked or expired closes the connection (it is a wrong credential, not a missing one).
- HTTP: `Bearer <KIM_HTTP_TOKEN>` gives `user`. Any other bearer value is looked up as a credential token.
- inproc (the CLI without a server, also in the seconds in which the server restarts): the CLI computes the principal with the same rules, from `KIM_TOKEN` and `KIM_SESSION_ID`, against the same table (`openBackend`). A command that carries an issued token (`KIM_TOKEN`) does not do this in a home that a server serves (one record says so: `server.served`, which a server start writes before it changes anything else and which nothing removes; a server from before that record left none, so its home counts from the next start, or from when the empty file is created by hand): it waits for the server, then says that the server is down, and a `hold`, `resume` or `close` is queued as saved, not yet in the ledger. A person without a token, and every caller in a home that never had a server, can still host; `KIM_SESSION_ID` is a self-declared name, not an issued credential. One exception: a home that never issued a credential to a person or a session cannot prove an owner, so a caller without a name is the owner there. Until 2026-12-25 these calls ran as the host, so a session that wrote during a restart was recorded as `user`. Everything the CLI does itself uses this one principal (`callerOf`): media attached or deleted without a server, and the author of a command in the retry queue. A credentials file that cannot be read gives `unknown` with a warning, never the owner.
- `Transport.call(module, op, req)` becomes `call(module, op, req, ctx)`. `Handlers` receive `(req, ctx)`, where `ctx.principal` is the principal. Internal module-to-module calls pass `system` principals.

## Where the principal replaces the caller's string

| Record | Today | After |
|---|---|---|
| `ledger.addThread.by` | `'user'` constant in `apps/cli/src/chat.ts:27` and the web page | the principal |
| `ledger.addInbox.by` | the same | the principal; `recentExchanges` and clarify pairing key on it |
| `ledger` transitions `actor`, `answeredBy` | `'user'` in the CLI and the web page | the principal; `EVENT_ACTORS` checks its kind |
| `registerArtifact.by` (p4 change `meta.by`) | optional string, else `'unknown'` | the principal |
| `meta.checks.reviewedBy` | a string the caller writes | the principal of the call that records the review; `change-self-review` compares principals |
| `INTENT_JUDGES` (`user`, `coordinator`) | a string | principal kind `user` or `coordinator` (proven) |
| grant `holder` and `caller.sessionId` | `--session` or `KIM_SESSION_ID` | the principal's id for `session`, `coordinator`, `declared`; the run id for `worker`; `--session` must match it when given |

Only a `system` principal may still pass `by` or `actor` in a request (the dispatcher and judgment runs write as themselves).

ID1b decisions (as built):
- The ledger binds at its handler boundary (`bindCaller`): `actor`, `by` and `answeredBy` become the principal, and `registerArtifact` always gets `by`. A replaced name is logged as `identity.claim.overridden`.
- The transition table is unchanged. `coordinator:`, `session:`, `declared:`, `worker:` and `unknown` act in the `user` actor class, as every caller did before. Only the owner checks tell them apart: `isOwnerActor` accepts `user` and `coordinator:<guid>`. It decides the p4 intent and reopen rules and whether a judgment run may relay a post as the user's answer (`via-not-a-user-post`).
- Binding applies to the commands of the ledger only; a query (`recentExchanges`, `inbox`, ...) is neither rewritten nor logged, because its `by` is a filter and not a claim. `evidence.answeredBy` of an answer is bound too, so `asks.answeredBy` is the principal.
- Readers that mean "a person wrote this" use `isHumanActor` of the contracts (the owner, `unknown` and every connection principal), the one rule behind the `user` class of `actorClass`, and not the literal `'user'`: the notifier's "not told back" rule, the import selection of a user decision, the inbox rows that `kim chat` and the web page show. `recentExchanges` with `by: 'user'` returns the exchanges of every author of that class. `isOwnerActor` stays where the meaning is the owner (p4 intent and reopen, a relayed post). J2 wakes on a comment by `user` alone (core-extensions 4.17); a person who writes in a terminal without the owner's token is not `user`, and `kim chat` says so under its receipt.
- `meta.checks.reviewedBy` stays a name the caller writes. Binding it needs the reviewer to record its own `review` artifact, which is the follow-up ID1e.

## Remaining risk

- Same operating system user: an agent can read `server.json`, and a session credential that an orchestrator puts in a session's environment can be read by that session. A worker can also read the environment of its own wrapper (the same user), which was started with the worker's own token (deleting a variable in the wrapper does not clear the operating system's copy of its start environment) and with none of the server's secrets. The record is accurate as long as agents use their own credential; WC2 (per-worker clone and home) removes the worker's access to the owner's files.
- Old records keep `by: "user"` for both the owner and sessions. They are not rewritten.

## Server secrets file

- The HTTP token, the Telegram token and the Telegram chat id move from the user-global environment into `<home>/state/secrets.env` (one `NAME=value` per line), readable only by the current user.
- The host reads the file at start and gives it precedence over its own environment. The server's tokens and the `secrets-env` plugin (secret references of channels) read through the same reader, so the file is the one place for all of them. A name missing from the file falls back to the environment, so moving the values is reversible and the old variables keep working until they are removed.
- The values are never copied into `process.env`, so a child process does not inherit them from the server. Logs name the variables only; a parse error names the line number, never its text.
- `kim secrets store <names...>` copies the named variables from the current environment into the file and prints names only. `kim secrets list` prints the names in the file.
- Optional follow-up: rotate `KIM_HTTP_TOKEN` and `KIM_TELEGRAM_TOKEN` once the user-global variables are removed, because earlier values may have reached a session's environment or a transcript.

## Review units

1. ID1a: `Transport.call` and `Handlers` take `ctx`; socket, http and inproc compute the principal; the credential table and `kim auth issue|revoke|list`. Contract change, merges first.
2. ID1b: the ledger write ops use the principal; `ActorClass` and `EVENT_ACTORS`; the CLI and the web page stop sending `by`.
3. ID1c: `resources` caller checks use the principal; `kim grant` takes the session from it.
4. ID1d: `sessions` issues and revokes worker tokens and strips `KIM_HTTP_TOKEN` and `KIM_TOKEN` of the server from a child's environment.

ID1d decisions (as built):
- The module takes an optional `workerCredentials: { issue(runId, ttlSec): Promise<string>; revoke(runId): Promise<void> }` (sessions cannot import the host). The host passes an adapter over its credential store (`workerCredentialsOf`); a host that only reads passes none. Without it, or when `issue` throws, the run starts with no credential and a warning is logged (fail-open).
- One credential per run: kind `worker`, subject the run id (kept as the run has it, not lower-cased), issued by the system principal `sessions`, ttl = the run's `timeoutSec` + 120 s (the store counts in whole minutes and rounds up). The schema re-request is a second process of the same run: the first credential is revoked and a new one issued, because a token is kept nowhere and cannot be handed on.
- Carrying the token: the wrapper's own start environment holds it as `KIM_RUN_CREDENTIAL`. The wrapper reads it once, deletes it from its own environment, and gives the agent `KIM_TOKEN` after it has applied `unsetEnv` and the spec environment, so a name in the unset list (the server's own `KIM_TOKEN`) never blocks it. The value is in no file: not `spec.json`, not the run folder, not a log or trace event. The only copy outside the agent is the wrapper's process environment for the life of the run (an operating system user can read it with the same rights as every other file of the owner; see the remaining risk).
- What the agent does not inherit: `spec.json` always lists `KIM_HTTP_TOKEN`, `KIM_TELEGRAM_*`, `KIM_TOKEN`, `KIM_SESSION_ID` (a declared identity is not ours to pass on) and `KIM_RUN_CREDENTIAL`, joined with the workspace's own list. The wrapper itself is started without those names too. The agent gets `KIM_RUN_ID` (not a secret, in the spec environment). `KIM_SESSION_ID` is not set for it, so its calls are `worker:<runId>`.
- Revocation: a run that ends in any way (`finalize`: finished, failed, timed out, a guard violation; `markLost`; `cancel`) revokes first, then closes the workspace. A failed revoke is logged and the expiry bounds it. At host start the credentials of kind `worker` whose run is not `reserved`, `launching` or `running` are revoked (`sweepWorkers`), and worker rows that have been revoked or expired for more than a day are dropped, so the file does not grow with every run.
- A server that stops while a run is attached does not revoke: the wrapper outlives the server and the next start adopts the run, whose agent needs its token (the ttl bounds a run that never comes back, and the next start's sweep revokes the credential of a run that is gone).
- Run environment variables (the agent): `KIM_TOKEN` (its credential), `KIM_RUN_ID`, and the workspace's own (`GIT_*` pins and `HOME`, WC1). The hand-off variable `KIM_RUN_CREDENTIAL` exists only in the wrapper's start environment.

ID1c decisions (as built):
- `bindResourceCaller` wraps the grant handlers. For a `session`, `declared` or `worker` principal, `caller.sessionId`, the key of an `external` holder and `approver` become the principal's id; a replaced name is logged as `identity.claim.overridden`.
- The user and a coordinator keep the names they give, because they act for other sessions (for example the release of a grant whose session is gone). An `unknown` caller keeps them too, as before identity was bound.
- A `run` holder belongs to the module: a call of any principal but `system` that names one is refused with an error, so no caller gets a free holder name.
- A client that has a credential and no session id sends the placeholder `CREDENTIAL_SESSION` (`from-credential`). The binder replaces it in `caller.sessionId`, `holder.key` and `approver` with the id of any principal that has one (the owner is `owner`, a coordinator, session, declared session or worker its own id). A principal with no id (`unknown`) is refused with an error, so the placeholder is never stored. The CLI does not build its default request id from the placeholder.
- `kim grant` needs no `--session` when `KIM_TOKEN` is set: the server takes the session from the credential.

# One-shot task specifications versus conversational delegation

Research note, written 2026-12-07 against repository commit 46c4cbd. This is a reference and an evidence trail, not a design document. The architecture documents in [docs/architecture](../architecture/README.md) stay the canonical design; nothing here changes them.

Evidence grades used throughout:

- **[read]**: the source text itself was read.
- **[secondary]**: only a summary or write-up of the source was seen, not the source.
- **[inference]**: a conclusion drawn here, not stated by any source.

## Summary

- Giving a worker one complete brief (goal, checkable success criteria, exception handling, scope, budget) is better than steering it through a conversation. The evidence is strongest for success rate (multi-turn underspecification costs a large share of accuracy) and consistent for cost (every extra turn re-reads the context, and delegation to extra agents multiplies token use).
- A one-shot brief only works if the brief is actually complete. Agents do not reliably notice what is missing, so completeness has to be checked by code before the work starts, and the missing items have to be collected and asked once, up front.
- Conversation does not disappear. It moves to the stage that writes the specification, and the execution stage becomes conversation-free: exceptions are handled by a table written in advance, instruction changes arrive as a new version of the brief that the worker reads at checkpoints, and success is judged from the results of the brief's own checks.
- The current design already does part of this (new session per step, context built from the ledger, required task fields). It still has four places where work turns conversational in ways that matter, plus two lower-impact ones (see [Current-state diagnosis](#current-state-diagnosis-at-46c4cbd)).
- A proposed direction is summarized at the end. It is not decided.

## Question

Is it better, for cost and for speed to a good result, to hand an agent a single carefully written instruction (definition of success, success conditions, exception conditions) instead of working through an ongoing chat? What do published practice and research say, and where in this system does work currently flow as a conversation?

The observed trigger: a coordinating session exchanging messages with many worker sub-agents consumed almost all of the usage in one hour (one coordinator and 31 sub-agents). A changed instruction reached a worker late and the same work was done twice. Workers stopped to ask questions. These observations are from operation and are not measured in this note.

## Findings by topic

### (a) One-shot specification versus iterative conversation

- Laban, Hayashi, Zhou, Neville, "LLMs Get Lost In Multi-Turn Conversation" (listed as ICLR 2026 in a proceedings index, not confirmed on the paper page). <https://arxiv.org/abs/2505.06120> [secondary]
  - When one instruction is split into pieces revealed over several turns, 15 models lose roughly 25 points on average (absolute, about 90% to about 65%; the abstract's headline 39% is a relative figure). Giving all pieces in a single turn recovers about 95% of single-instruction performance. The loss appears with as few as two pieces.
  - Stated cause: models assume early, answer early, and do not recover from a wrong turn. One summary reports that telling the model the conversation is multi-turn gains only about 1% (not checked in the paper). Lowering temperature does not remove the unreliability.
- Claude Code best practices. <https://code.claude.com/docs/en/best-practices> [read]
  - Naming the file, the symptom and what "fixed" looks like up front saves correction rounds. After two failed corrections, clearing and writing one better prompt beats a third correction, because the failed attempts are re-read every turn.
  - Before leaving a task unattended, five questions: does it know what done looks like, can it check its own work, what may it touch, what stops it (turn or budget limits), where does the result go and who signs off. Without a person to catch a wrong assumption, the run builds on it all night.
  - Balance: exploratory requests may stay vague, and when the goal is not yet known the page recommends having the model interview the user, write a specification file, and then build from that file in a fresh session. Conversation is used to produce the specification, not to execute it.
- Anthropic, "Building effective agents". <https://www.anthropic.com/engineering/building-effective-agents> [secondary]
  - Use the simplest solution that works. Work that decomposes into fixed steps is more predictable as a workflow than as an open agent loop.

### (b) Parts of a good task specification

- Anthropic, "How we built our multi-agent research system". <https://www.anthropic.com/engineering/multi-agent-research-system> [read]
  - A delegated task needs an objective, an output format, guidance on tools and sources, and clear task boundaries. Short instructions such as "research the shortage" were misread or duplicated by sub-agents.
- Anthropic, "Effective harnesses for long-running agents". <https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents> [secondary]
  - A structured feature list with a pass/fail field per feature, read at the start of every session, prevents declaring the whole job finished too early. A progress file plus version-control history serves as the checkpoint; a session that cannot finish reverts to the last clean state and records what it tried.
- OpenAI, GPT-5 prompting guide. <https://cookbook.openai.com/examples/gpt-5/gpt-5_prompting_guide> [secondary]
  - "Agentic eagerness" is tunable: a persistence block reduces unnecessary clarifying questions; exploration gets stop criteria and an escape hatch. The exact wording of the persistence block was not verified.
- Synthesis [inference]: the parts are goal, success criteria that can be checked, how each is checked, output format, scope and prohibitions, budget and stop conditions, pre-decided defaults, and exceptions with the action for each. No primary source found states "exception conditions with an action per exception" as a named component; that part is extended here from the boundary and stop-condition guidance above.

### (c) Delegation briefs in multi-agent systems, and failures

- Anthropic multi-agent research system (link above) [read]
  - Agents use about 4 times the tokens of a chat; multi-agent systems about 15 times. Token use alone explained about 80% of performance variance on one browsing benchmark, which is why that cost is justified for research and not automatically for other work.
  - Failures listed: dozens of sub-agents for a simple query, sub-agents distracting each other with updates, continuing after enough results, vague delegation causing duplicated or missing work. Coding has fewer parallelizable tasks than research, and real-time delegation is still weak.
- Cognition, "Don't Build Multi-Agents". <https://cognition.com/blog/dont-build-multi-agents> [read]
  - Share full context, not only messages. Actions carry implicit decisions, and parallel workers that make conflicting assumptions produce results that are hard to merge.
  - A later update reportedly settles on several agents contributing intelligence while writes stay single-threaded [secondary].
- Cemri et al., "Why Do Multi-Agent LLM Systems Fail?" (NeurIPS 2025 datasets and benchmarks track). <https://arxiv.org/abs/2503.13657> [secondary]
  - Taxonomy built from 1,642 execution traces: specification and design issues, inter-agent misalignment, and task verification (premature ending, weak checking). Share of failures per category is roughly 42%, 37% and 21% in one summary.
  - **The figures differ between summaries** (inter-agent misalignment is given as about 37% in one and about 32% in another). Check the paper before quoting a number.
- Reading [inference]: most failures sit in the specification and in verification, not in model capability, so investment belongs in the brief and in checks.

### (d) When the specification is insufficient

- "Ask or Assume? Uncertainty-Aware Clarification-Seeking in Coding Agents". <https://arxiv.org/abs/2603.26233> [secondary]
  - Left alone, agents proceed on assumptions. A scaffold that detects underspecification separately from execution reached the resolve rate of an agent given the full specification (69.4% on its benchmark) and asked less on easy tasks.
- Ambig-SWE. <https://arxiv.org/abs/2502.13069> and Ambig-DS. <https://arxiv.org/abs/2605.09698> [secondary]
  - Agents default to non-interactive behavior and cannot reliably tell underspecified inputs from well-specified ones. Specific, actionable questions recover most of the lost performance.
- Ordering by expected efficiency [inference]:
  1. Before starting, code finds the missing items and asks once, in one batch, with a recommended answer for each.
  2. During the run, foreseeable exceptions are handled by a table written in advance, and the handling is recorded.
  3. An exception not in the table gets a conservative default (stop and record); only irreversible matters become a question.
  4. Instruction changes arrive as a new version of the brief that the worker reads at checkpoints.
  A question in the middle of a run is the most expensive path: the worker stops and any time-limited resource it holds sits idle.

### (e) Caching, context size and cost

- Prompt caching documentation. <https://platform.claude.com/docs/en/build-with-claude/prompt-caching> [read; first 100,000 characters only]
  - Cache reads cost 0.1 times base input in general, 0.05 times for two current model families, and 0.025 times for two others. Cache writes cost 1.25 times (5-minute lifetime) or 2 times (1-hour lifetime). The default lifetime is 5 minutes and is refreshed on each use.
  - Consequence [inference]: in a conversation every turn re-reads the whole context at the read price, so cost grows with turns times context size. After a pause longer than the lifetime the whole context is written again at the write price. On the default 5-minute lifetime, a coordinator that waits for worker replies for more than a few minutes pays that repeatedly; the Claude Code page says an interactive session on a subscription keeps its cache about an hour, so the effect is largest on API keys and for sub-agents. Cache hit rates were not measured here.
- Claude Code best practices (link above) [read]
  - Sub-agents count against the same usage as the main conversation and must gather context from scratch, so they can be slower than doing the task in place. Clearing between unrelated tasks stops the next task paying for the previous one's history.
- Design measurements recorded in this repository (`docs/architecture/core.md` line 323): a first call of about 59K tokens for one provider and about 32K for another. Thirty-one sub-agents each starting from that would spend about 1.8M input tokens on starts alone [inference: 31 times 59K].
- Anthropic, "Effective context engineering for AI agents". <https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents> [secondary]
  - Use the smallest set of high-signal tokens; retrieve data just in time; split long work with notes and sub-agents. This matches the repository's rule "recent conversation window plus everything else read from the ledger".

Counter-evidence and limits: exploratory work, or work whose goal is not yet known, is better served by conversation (Claude Code documentation). The finding that agents do not ask when they should means "send one message" is not by itself safe; it means missing information has to be found by code.

## Current-state diagnosis (at 46c4cbd)

Already aligned with the finding:

- A new session per step, with context built from the ledger: `docs/architecture/core.md` decision 8 (line 43) and section 4.3 (lines 328 to 345).
- `create` refuses a task whose `body.purpose`, `successDefinition` or `detail` is empty: `core.md` line 374; the roadmap unit that completes it is in `docs/architecture/roadmap.md` (lines 125 to 128).
- A session does not write state; it only returns the result schema: `core.md`, decision 3.
- The built-in judgment path reads the recent exchanges of the same author from the ledger instead of keeping a chat session (`core-extensions.md` line 215; `sites/inbox.md`).

Where work flows as a conversation:

| # | Place | Evidence | Problem |
|---|---|---|---|
| D1 | Inbox `clarify`, then a follow-up entry, then `create` | `packages/core/dispatcher/persona/kimbiseo/sites/inbox.md`; `core-schema.md` line 13 (inbox `status`, `reply`); `core.md` line 374 | The reply is one short question. Several missing fields mean several round trips [inference]. This is the authoring stage, so conversation is legitimate here, but it should be one batched question. |
| D2 | Worker result `outcome=ask` becomes a question | `core-schema.md` line 103 (V9); `core.md` lines 328 to 345; `core-schema.md` line 14 (`asks`) | A question during a run is a normal transition. The question kinds (`direction`, `decision`, `user_action`) do not separate "should have been in an exception table" from "genuinely new decision". The task stops. |
| D3 | A changed instruction has no path to a running worker | `core-schema.md` line 116 (V22 leaves `rev` unchanged; the new value is used from the next context bundle); `sites/thread.md` (a `note` changes nothing); `core-schema.md` line 11 (`note` does not raise `rev`) | No point at which a running worker reads new thread entries or a changed brief was found in the documents [inference: none exists]. There is no brief version and no breaking versus compatible distinction. |
| D4 | Success is judged from the worker's own report and a person's confirmation | `core-schema.md` lines 97 to 98 (V5, V6); `core-extensions.md` lines 64 to 67 (`requireReview`) | `successDefinition` is free text, so code cannot judge it. A self-report, a model review run, or a person decides. |
| D5 | A user entry on a task thread that needs interpretation triggers a judgment run | `core-extensions.md` line 216; `sites/thread.md`; the daily cap is in `core.md` decision 9 (line 44) and the judgment batch unit in `roadmap.md` | Bounded by a daily cap and intended; low impact. |
| D6 | A `judgment` wait asks a model | `core-extensions.md` line 217; `core-schema.md` line 65 | Lower impact: cases an exception table could settle by code still reach a model call. |

Not read: the implementation of the judgment plugin's prompt assembly, the worker start prompt, and whether a worker can already read the ledger during a run. The checkpoint idea below depends on the last point.

## What this means for the design

The statements in this section are this note's recommendations drawn from the findings, not decisions.

- A task's success definition should be a set of checks the system can run, not a sentence.
- The specification is a versioned property of the task in the ledger, the single source of truth; reports are derived from check results.
- Completeness is a code gate, and a missing item produces one batched question before the task becomes ready, never a stream of questions during the run.
- Exceptions are a table (condition, action, whether the action is reversible) with a mandatory catch-all row that never means "carry on silently".
- A change to the specification is classified by code as compatible (read at the next checkpoint) or breaking (cancel and restart), instead of being sent as a message.
- Success is decided from the recorded results of the specification's own checks.
- Authoring needs help, and so does importing: a specification should be produced through a guided, brainstorm-style flow (design notes, then an implementation spec), and tasks that arrive by import or from an external tracker have to be given a defined way to get their specification filled in. Both are open items below.

## Proposed direction (first draft; adopted in a changed form)

This section is the first draft written together with the findings and is kept as the record of where the idea started. The adopted form differs in one important way: a full specification on every task would make small requests heavy, so the full specification belongs to the milestone, a task inherits it by reference and adds only a goal and one check, and a request that only needs an answer gets a template with no question. The adopted design, with its tables and transitions, is in decision 27 of [core.md](../architecture/core.md), section 5.3b of [core-schema.md](../architecture/core-schema.md) and the SP units of [roadmap.md](../architecture/roadmap.md). Where this section and those documents differ, those documents are authoritative.

- **Specification as a property.** A task gets a versioned `spec` (goal, detail, success criteria each with a check kind such as command, file, artifact field, review or user confirmation, exceptions, scope, pre-decided defaults, output, budget) and a `specRev`. The existing free-text task fields are folded into it so the same fact is not stored twice. Tasks owned by an external tracker keep the specification separate from fields the tracker owns.
- **Gate.** A pure function checks the specification and returns pass or a list of missing paths with reason codes. A task becomes ready only on pass. A gate failure raises one batched question per specification version.
- **Transitions (draft).** Twelve transitions: set the specification, gate pass, gate fail with one batched question, answer fills the gaps, compatible change while running, breaking change while running (cancel, raise revision), refuse a result that saw a stale breaking version, handle a table exception and record it, restrict worker questions to what the table cannot cover, judge success from check results, retry on failed checks with a limit, ask only after the limit.
- **Worker rule.** A worker reads the current specification at start and at checkpoints; it is never sent a message.
- **Authoring and import (open).** A guided flow that helps fill the specification (brainstorm, design notes, implementation spec) and a defined path for imported and tracker-sourced tasks (for example, imported tasks carry no specification and the gate applies when they are first made ready, not at import).
- **Milestone placement (draft).** A new group SP1 to SP5: schema and gate, assisted authoring and defaults, running-time reads and revisions, exception table execution, check execution and result judgment, then a measurement unit. Only the first one or two units are suggested before cutover. The main overlap to resolve is with the review stage (`requireReview`) in the tracker switchover milestone, which changes the same transitions.
- **Measurement (draft).** Tokens per task, questions asked during a run, batched specification questions, rework rate caused by a breaking change or a failed check, first-pass rate, time to done, time a person spent being asked, and the cost of writing the specification. Collect a baseline before cutover, then compare with the gate off, warning, and strict.
- **Expected effect.** All of it is an estimate, and there is a counter-risk: writing the specification costs tokens, so comparison must be on total tokens per task, not on the run alone.

## Evidence quality

- Read directly: the multi-agent research system article, the prompt caching documentation (first 100,000 characters), the Claude Code best practices page, and the repository's own design documents and persona files at the commit above.
- Seen only through summaries: "Building effective agents", the context engineering article, the long-running harness article, the Cognition article's later update, the failure-taxonomy paper, the multi-turn degradation paper, the three clarification papers, the OpenAI prompting guide.
- Figures that differ between summaries: the failure-taxonomy category shares. Verify before quoting.
- Not measured: cache hit rate, actual usage breakdown of the observed incident, and the cost of writing specifications.
- Not read: the implementation of judgment prompt assembly, the worker start prompt, any worker-side ledger read command.
- Inferences are marked inline; nothing marked [inference] should be cited as a finding of a source.

## References

1. Laban, Hayashi, Zhou, Neville. LLMs Get Lost In Multi-Turn Conversation. <https://arxiv.org/abs/2505.06120>
2. Claude Code documentation, Best practices. <https://code.claude.com/docs/en/best-practices>
3. Anthropic, Building effective agents. <https://www.anthropic.com/engineering/building-effective-agents>
4. Anthropic, How we built our multi-agent research system. <https://www.anthropic.com/engineering/multi-agent-research-system>
5. Anthropic, Effective harnesses for long-running agents. <https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents>
6. Anthropic, Effective context engineering for AI agents. <https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents>
7. Claude API documentation, Prompt caching. <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
8. OpenAI Cookbook, GPT-5 prompting guide. <https://cookbook.openai.com/examples/gpt-5/gpt-5_prompting_guide>
9. Cognition, Don't Build Multi-Agents. <https://cognition.com/blog/dont-build-multi-agents>
10. Cemri et al. Why Do Multi-Agent LLM Systems Fail? <https://arxiv.org/abs/2503.13657>
11. Ask or Assume? Uncertainty-Aware Clarification-Seeking in Coding Agents. <https://arxiv.org/abs/2603.26233>
12. Ambig-SWE: Interactive Agents to Overcome Underspecificity in Software Engineering. <https://arxiv.org/abs/2502.13069>
13. Ambig-DS: A Benchmark for Task-Framing Ambiguity in Data-Science Agents. <https://arxiv.org/abs/2605.09698>

# The web page: rules and the completion check

## Executive Summary

- Goal: a web page is finished only when it meets these criteria. They are checked before every deploy that changes a page.
- Scope: every page of `apps/server/src/web`.
- Impact: a page that fails a criterion is not deployed; the owner is not asked to ask for the basics.

## Non-Obvious Decisions

- **The rule of core.md NOD 25 stays the first criterion.** This file adds the use criteria; it does not repeat the 1:1 rule's reasons.
- **The check is a list, not a taste.** Each criterion can be answered yes or no by looking at the page or at its test.

## 1. Completion criteria

A page is done when all of these hold.

1. **1:1 with the CLI** (core.md NOD 25): the page matches one CLI command, or one module's internal state; nothing is built only for the web; every value it shows is visible through `kim`; the page prints "Same in the CLI: ..." naming the command of what is on screen.
2. **List, then detail.** Anything with more than a handful of items opens as a short list (one line each: name, state, the one or two numbers that decide whether to open it). The detail opens by a click on a row and has its own address (`#/<page>/<id>`) that can be shared and reloaded. The CLI has the same two steps (`kim <noun>` and `kim <noun> show <id>`).
3. **A long list is grouped, sorted and filtered by default.** More than about 15 items arrive grouped by a stored attribute, in a stored order, with a filter on state and a text search. The group and the order are data of the item (roadmap-view.md), not a choice made by the page. The grouping and sorting controls exist on the page and in the CLI options.
4. **Empty, loading and failed states are drawn** (an empty list says why; a failed query names the page and the reason).
5. **Phone width.** At 375 px there is no sideways scroll of the page, targets are at least 44 px, text at least 16 px in inputs, and the list stays one column.
6. **Light and dark**, contrast of text at least 4.5:1, a visible focus ring, no color as the only signal.
7. **Text goes in with `textContent`**; no `innerHTML`, no inline handler (the page CSP).
8. **Cost.** A screen makes few calls and moves little data (what a screen reads is listed in its page comment), and an unchanged refresh does not redraw or move the focus.

## 2. Check before a deploy

For each page that changed:

1. Run the page tests (logic and DOM) and `npm run receipt`.
2. Read the page against the list above (the `ui-ux-pro-max` skill is the review lens for 2 to 6).
3. Take a screenshot at 375 px and one at desktop width, in light, of the list and of one detail; look at them.
4. Say in the deploy note which criteria were checked and any that is knowingly open, with its reason.

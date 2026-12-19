// What a caller can do about a refusal, from one table of reasons, so no command keeps its own wording.

/** The next step after a refused hold, resume or close; null when nothing helps. `session` is the session id the terminal declares, if any. */
export function transitionNext(reason: string | null, session: string | undefined): string | null {
  if (reason === 'not-decider') {
    const who = session ? `session ${session}` : 'a session';
    return `note: this terminal acts as ${who}, which is not the decider of this hold; resume it on the task page (the owner) or from a coordinator`;
  }
  return null;
}

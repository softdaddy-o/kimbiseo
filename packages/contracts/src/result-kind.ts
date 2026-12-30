import { z } from 'zod';

// A file of its own without imports from this package: the contracts of the ledger and of the providers both use it, and those two import each other.

/**
 * What the worker states about its result (workflow-config.md 5.4). `unstated`: it said nothing. No code turns a missing statement into `done`,
 * because only a stated `done` may close a task without a person or be recommended for acceptance.
 */
export const ResultKindSchema = z.enum(['done', 'progress', 'blocked', 'unstated']);
export type ResultKind = z.infer<typeof ResultKindSchema>;

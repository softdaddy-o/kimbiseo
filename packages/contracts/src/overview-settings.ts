import { z } from 'zod';

const groups = z.array(z.string().trim().min(1));
/**
 * `overview.json` of the config folder: the groups of `kim roadmap` that are company work, and those that are personal. A group in neither list, and a roadmap without
 * a group, is unknown: the company view leaves it out and says that there is one.
 */
export const OverviewSettings = z.object({ companyGroups: groups.min(1), personalGroups: groups.default([]) }).strict()
  .refine((s) => !s.companyGroups.some((g) => s.personalGroups.includes(g)), 'a group is in both lists');
export type OverviewSettings = z.infer<typeof OverviewSettings>;

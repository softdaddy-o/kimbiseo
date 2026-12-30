import { z } from 'zod';

/** `overview.json` of the config folder: the groups of `kim roadmap` that are company work. Every other group, and a roadmap without one, is personal. */
export const OverviewSettings = z.object({ companyGroups: z.array(z.string().trim().min(1)).min(1) }).strict();
export type OverviewSettings = z.infer<typeof OverviewSettings>;

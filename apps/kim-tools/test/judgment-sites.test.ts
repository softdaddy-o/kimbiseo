import { describe, expect, it } from 'vitest';
import { SITE_OPS } from '@kimbiseo/ledger';
import { siteOps } from '@kimbiseo/dispatcher';

// Two places name the ops a judgment run may request at a site: the persona data the dispatcher tells the model (sites.json),
// and the set the ledger checks when it applies the actions. They must stay the same set.
describe('the allowed ops of a site', () => {
  it.each(['inbox', 'thread', 'wait'] as const)('%s: sites.json of the persona equals SITE_OPS of the ledger', (site) => {
    expect([...siteOps(site)].sort()).toEqual([...SITE_OPS[site]].sort());
  });
});

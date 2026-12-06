# p4 (draft)

Workspaces and a submission-scope rule for projects kept in P4.

- `workspaces/p4.json`: the default workspace of a project on one machine (plugin `workspace-p4`: a new pending change
  list per task, never added to another person's change list).
- `policies/submission-scope.json`: the general rule. A session submits only when every changed path is in an allowed
  class, the change list is its own, the checks passed and an independent review passed. The path classification
  table and the allowed classes are values (private), not part of this pack.
- `signals/changelists.json`: change list state as `external` signals.

Status of the code: the `workspace-p4` plugin and the policy engine that reads the rule belong to the `workspace` and
`policy` slots (core 4.15.1 and 4.15.4), whose contracts are not in this milestone. This draft fixes the data they read.
Server and client names, the path table and the password secret name are filled in by the installer in the values file.

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.

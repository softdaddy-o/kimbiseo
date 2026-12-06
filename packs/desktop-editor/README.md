# desktop-editor (draft)

One resource per machine for a desktop editor application, leased exclusively.

- `resources.d/editor.json`: a one-line registration for the `process` resource plugin (existence only). The resource is
  `userProtected`: the system asks for a release through a directive and never ends the process.
- It is gated by `presence-<machine>` of the pack `desktop-presence`, so no lease is granted while the user is at the PC.
- `templates/editor-task.json`: a task template with `needs: [{kind: "desktop-editor"}]`; the lease asks any editor
  resource of that kind.

Not in this draft (later, M10): the default `resource-app-editor` plugin with `bind` (tool port, project path in the run
context) and a release actor that checks for unsaved work before acknowledging a directive.
`options.toolPortMin` and `options.toolPortMax` are carried for that plugin.

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.

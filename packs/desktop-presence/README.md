# desktop-presence (draft)

Keeps leases off a PC while its user is using it (core 4.15.3).

What it adds: one resource file, `presence-<machine>`, owned by a presence plugin. Other resources of the same
machine name it in `gatedBy`. While the plugin answers `available: false` with a `busyReason`, every gated
resource is refused a lease; the lease stays `requested` and is granted at the next round after the user is idle.

What it does not ship: the plugin that reads input idleness. That reading depends on the desktop system, so it is an
environment decision. A plugin only has to pass the `resource` conformance suite and answer
`observe(def) -> { present: true, available: boolean, busyReason?: string }`, using `def.options.idleSeconds`.

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.

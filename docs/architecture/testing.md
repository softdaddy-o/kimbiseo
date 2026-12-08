# Testing with fakes

A package test names the fakes of its neighbors and nothing else. Fakes are plugins: they live in their own package, are loaded through the registry and pass the conformance suite of their slot, so a fake cannot drift from the contract.

| Slot | Fake used in tests | Scripted through options |
|---|---|---|
| provider | `@kimbiseo/provider-fake` (runs a scripted stand-in CLI that ships in the package) | prompt markers such as `[fail]`, `[rate]`, `[crash]`, `[sleep=ms]`, `[mark=file]`; option `executable` |
| storage | `@kimbiseo/storage-memory` | none |
| transport | `@kimbiseo/transport-inproc` | none |
| tracker | `@kimbiseo/tracker-fake` | the `world` object (down, failNext, versions) |
| policy | `@kimbiseo/policy-content` | its rule options |
| workspace | `@kimbiseo/workspace-none` | none |
| resource | `@kimbiseo/resource-fake` | `world` (what `observe` answers per resource id), `failing` |
| usage | `@kimbiseo/usage-fake` | `readings` per account id, `failing` |
| judgment | `@kimbiseo/judgment-fake` | `script` (one step per call) |

`tools/test/fakes.test.ts` holds this table as data. It fails when a slot has no row, and for each row it loads the plugin through the registry and runs its conformance suite with nothing skipped.

## Using a fake

```ts
const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/usage-fake', options: { readings: { a1: [{ kind: '5h', usedPct: 40 }] } } }] });
const reader = registry.usage.get('fake');
```

Boundary rules apply: a test imports contracts, its own package and `@kimbiseo/sdk/testing`, and reaches plugins through the registry.

## Known duplication

`@kimbiseo/sdk` still exports `createFakeProvider`, a second copy of the provider fake used by older tests. Moving those tests to the registry and deleting the copy is part of W0b and W0d, where those tests are touched anyway.

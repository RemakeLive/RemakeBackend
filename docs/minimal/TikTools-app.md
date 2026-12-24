# TikTools-app work, separate from this branch

The app already has an independent memory host. At [52b72ad](https://github.com/RemakeLive/TikTools-app/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889/src/web/demo), main.ts configures instance-scoped storage before loading mount-demo.ts. The latter wires the simulated client into mountWorkspace. storage.ts separates instances by prefix and supports in-memory fallback. There is no reason for this path to start RemakeBackend.

App #528 and plugin #30 already expose the gift and follow templates after simulated installation. The existing [browser case](https://github.com/RemakeLive/TikTools-app/blob/52b72ad2dfa64d1029eb18cb37073e97c1a67889/tests/demo-browser/plugin-install.spec.ts) ends at template visibility. A full navigation creates a fresh memory host.

## Next acceptance test

1. In the demo build only, initialize a fresh instance with two inert local overlay fixtures, a deterministic clock and an empty simulated installation. Bundle JSON and local assets with that build. Exclude all production signing, provider discovery, package installation, service calls and persistent account state.
2. In the same page, complete the existing review simulation, select “Follow alert on overlays”, select only overlay B and enable the rule.
3. Inject one synthetic follow from a named fixture viewer. Assert exactly one visible preview on B with the expected text, none on A, no network calls, then reset and confirm the instance is empty.
4. Prefer the existing in-app navigation. If preview requires a new tab, use an explicit same-origin one-use session handoff bound to the opener, instance and expiry. Transfer only the validated fixture selection, discard on receipt or close and reject other senders. Never transfer tokens or production data.

This is a client backlog item. No browser test or app change was made here. The standalone SDK smoke test is separate from the browser initializer.

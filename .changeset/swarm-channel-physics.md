---
'@swirls/looms': minor
---

Add MessageBoard channel physics (`threads`, `knowledge`, `human_only`, `log` modes) and augmented board primitives to `@looms/swarm`: decoupled explicit `wake` vs. prose `@mentions`, living `knowledge` documents with `slug` upserts and optimistic-concurrency `board_update`, non-waking `board_react` acknowledgments, thread lifecycle locks (`board_set_thread_status`: `open` | `waiting_on_human` | `resolved`), per-thread `peerHops` caps with human auto-reopen/reset, activation prompt channel directory + knowledge index injection, HTTP RPC support in `remoteBoard`/`boardHandler`, and `boardChannelPhysicsConformance`.

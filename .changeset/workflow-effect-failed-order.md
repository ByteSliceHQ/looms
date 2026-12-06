---
'@swirls/looms': patch
---

A workflow node failed by its effect is settled once, by its `workflow.node.finished`, so its failure policy acts on it once.

- Before, `runtime.effect.failed` marked the node failed in the thread's state at once and queued its `workflow.node.finished` to follow. When a schedule was due at that moment, which is common when other nodes run beside it, the failure policy could read the failure and act before that event landed. The late `workflow.node.finished` then failed the node again over what the policy had done. A host saw, by policy:
  - `skip`: the node skipped, then failed, then skipped a second time; a step after it started while it read as failed, so `ctx.steps` said `failed` where the policy had skipped it.
  - `fallback`: the node skipped, failed and skipped again, and the fallback ran twice; while the node read as failed, its results gave null instead of the fallback's value.
  - `retry`: the late event failed the next attempt while it was running, and the policy started yet another attempt, so an attempt was used up and its result ignored.
- Now the node reads as running until its `workflow.node.finished` lands, and the policy acts only after it, once.
- A node whose outcome is decided and whose `workflow.node.finished` is queued can no longer be settled a second time before that event lands. Before, a wait satisfied in that window replaced the queued outcome: for example, a map item that finished after another item had failed its map, under `onItemFailure: 'stop'`, could turn the map's failure into a success holding that one item's output.

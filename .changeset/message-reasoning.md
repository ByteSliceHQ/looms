---
'@swirls/looms': minor
---

A model's thinking is kept with its reply and sent back on the next call. `Message` has an optional
`reasoning` list, each part with its `text` and the `metadata` its provider sent beside it (a
signature, for one). `vercelLlm` fills it in and `toModelMessages` replays it. A custom adapter does
the same with `toLoomsReasoning(step.reasoning)`. Before this, a model that thinks between tool
calls was never shown its own earlier thinking, so it worked the same things out again each turn.

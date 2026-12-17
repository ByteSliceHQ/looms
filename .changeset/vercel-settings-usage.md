---
'@swirls/looms': minor
---

`vercelLlm` sends an agent's `settings` to the model and reports the usage the provider gave.

- `settings: { temperature, maxTokens }` used to be dropped, so every call ran on the provider's defaults. Both now reach the model on streamed and non-streamed calls, `maxTokens` as the AI SDK's `maxOutputTokens`.
- A streamed call used to report no input tokens and the length of its text as output. It now reports the provider's token counts, so `agent.turn.usage` and the `tokenUsage` projection are right, and `compactAt` takes effect for streamed calls.
- Usage also has `cacheRead`, `cacheWrite` and `reasoning` where the provider reports them, and `model`, the model that served the call.
- A call whose provider reports no token counts has no `usage` and records no `agent.turn.usage`, where its output used to be counted from the length of its text.

Check the `maxTokens` of your agents before you upgrade, since it now takes effect. A low value can cut replies off. A reply cut off before it calls a tool continues for up to two more turns, and the third cut-off reply in a row fails the exchange. Agents that stream and set `compactAt` will start to compact.

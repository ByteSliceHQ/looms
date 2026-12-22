---
'@swirls/looms': minor
---

`boundedThinking(llm, { maxChars })` stops a model that thinks in circles. A call that has thought
that long without starting to reply is ended, and the model is given its thinking back and asked to
answer from what it had already settled. `LlmCompleteArgs` has two new optional fields for it:
`onThinkingDelta`, which hears the thinking as it streams, and `thinking: 'off'`, which asks for a
reply without thinking first. `vercelLlm` supports both.

---
'@swirls/looms': minor
---

An agent whose model reply is cut off at the output limit goes on instead of ending its work.

- Before, a reply that reached the model's output limit with no complete tool call was taken for the agent's final answer: the run completed, or the conversation got an `answered` reply, with half a text or none. Now the agent keeps the text and takes another turn. That call ends with a note that tells the model its reply was cut off, that an unfinished tool call was not run and would be cut off again, and to do less in one reply. The note is not added to the conversation.
- The reply and the thread's output hold the whole text, from the first cut-off reply to the one that finished it.
- Three cut-off replies in a row end the exchange with a `failed` reply that says the model reached its output limit. A one-task agent's thread fails. These turns count toward `maxTurns`, and `stopWhen` still ends the exchange where it says to.
- `AgentTurnResult` has an optional `finishReason`, which `vercelLlm` fills in for streamed and non-streamed calls. `vercelLlm` also leaves out a tool call the limit cut off partway, which used to be requested with its unfinished input. A custom `LlmAdapter` or `runTurn` gets the new behavior by returning `finishReason: 'length'`.
- Each cut-off reply is recorded as the new durable event `agent.turn.cut_off`, with `turn`, `count` and `continues`.

An agent that relied on a low output limit to shorten its answers now gets up to two more turns, and fails if none of them finishes. Ask for a short answer in its instructions, or end the exchange with `stopWhen`.

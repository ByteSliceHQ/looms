---
'@swirls/looms': patch
---

A stopped turn's open tool calls are answered directly after the call, so the agent's next turn reaches the model.

- Before, when `agent.turn.stopped` reached an agent whose turn waited on a tool (or on a child agent a tool started) and a message had arrived meanwhile (a non-interrupt steer, or a message sent to a conversation), the result that closes the call ("Stopped before the tool returned a result.") was appended after that message. The Anthropic and OpenAI APIs refuse a conversation in which anything sits between a tool call and its result, so every later turn of that agent failed at once with "Model call failed", and the agent never worked again. A stop with no message waiting was not affected.
- Now the closing result goes directly after its call, ahead of any message that came while the call ran, as a tool result that arrives in time already did. The next turn sees the call, its stopped result, then the waiting message and whatever was sent after the stop.
- A conversation an earlier release already left in that order stays refused: send it to a new conversation.

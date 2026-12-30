---
'@swirls/looms': minor
---

Views of a run, live thinking, and one fewer call before a worker's handler.

- A `view` grant (`issueRunGrant` with `access: 'view'`) lets a subscriber see part of a run without
  reading its log. Say what each view shows with `views` on a `LoomsDurableObject`. It opens over a
  WebSocket, resumes where it left off, and every other read is refused. An `authorize` of your own
  opens one with `authView`.
- What a model thinks streams as `agent.turn.thinking_delta`, where the adapter reports it, and
  `foldAgentConversation` shows it as `thinking`.
- A worker can ask for its secrets with its `started` callback (`withSecrets`), and the queue
  consumer does, so an attempt makes one call to the host before it runs instead of two. A worker on
  this version works against an older host, which it asks for the secrets separately.

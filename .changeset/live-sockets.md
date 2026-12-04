---
'@swirls/looms': minor
---

Live subscriptions hold up on WebSockets, and a workflow run has a live view.

- **Heartbeat.** `createLoomsStore` and `subscribeEvents` ping an open WebSocket every 30 seconds (`heartbeatMs`, `0` turns it off). The Durable Object already answers `ping` with `pong`. A socket that hears nothing for two intervals is closed with code 4001 and reopened from the last sequence it delivered, so a connection that died without closing is noticed. `socketHeartbeat` is exported for hosts that open their own sockets.
- **Grants on sockets.** A read grant now rides as the WebSocket's subprotocol, which the Durable Object's `grantAuth` already accepts and echoes, instead of the `grant` query parameter, so it stays out of URLs and logs. SSE and HTTP reads still send `grant`. `subscribeEvents` takes `grant` per subscription as a string or a function, sync or async, asked again on every connection so a short-lived grant can be renewed.
- **Workflow run view.** `workflowRunFold()` (from `@swirls/looms/workflow`) is a live fold over a workflow run: its input, each node as it starts and ends with its result, error, branch, skip cause, attempts and timing, the run a node launched, and how the run ended. `foldWorkflowRun(events)` folds a list for servers and tests, and `useWorkflowRun(store)` from the new `@swirls/looms/workflow/react` reads it from a run store.

**Breaking:** a WebSocket subscription with a grant no longer sends `grant` in its URL. A host that authorizes sockets by reading the query parameter itself, rather than through `grantAuth`, must read `Sec-WebSocket-Protocol` too. `SubscriptionSocketConstructor` now takes `(url, protocols?)`.

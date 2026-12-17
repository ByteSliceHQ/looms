---
'@swirls/looms': patch
---

A step's waits are registered before its worker attempts are dispatched.

Since 0.40.1 a worker's callbacks no longer wait for the run's running wake. A step that invokes a worker effect and waits for the event its worker signals (`[invoke(remote), wait(...)]`) used to have its wait registered before the worker's `started` callback was answered. A fast worker could now signal before the wait existed, and the run waited forever.

Now, before a wake dispatches worker attempts, it registers every `runtime.wait` that leads its (thread, causing event) group, in process and in order. The rest of each group, such as a slow local effect, still runs after the dispatch, so a worker attempt does not wait for it.

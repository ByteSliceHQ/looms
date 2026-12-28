---
'@swirls/looms': patch
---

A run no longer waits forever for a child run that finished very quickly. A launch and the wait for
its child reach the log together, once every launch of the step has been answered, so a quick child
could settle before the wait existed and nothing looked back at it. The run now keeps such a
settlement and satisfies the wait with it as soon as the wait is registered. A child that settled
before its launch was recorded is also no longer counted as running, which could hold up canceling
a run that waits for its children to close.

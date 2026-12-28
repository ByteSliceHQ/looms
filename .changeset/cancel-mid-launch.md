---
'@swirls/looms': patch
---

Canceling a run now also cancels a run it was in the middle of launching. The cancel aborted the
launching effect while the target was still accepting the launch, so the child started and the
parent had no record of it: nothing closed the child, and canceling the parent again did not reach
it. An attempt that is aborted or times out now waits up to ten seconds for the targets of the
launches it sent, and records them.

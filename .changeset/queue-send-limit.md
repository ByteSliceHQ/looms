---
'@swirls/looms': patch
---

A queue send that never answers no longer holds up its run.

`cloudflareQueueWorker` waited for a send with no limit, so one that Cloudflare never answered left the
run standing until the platform ended the alarm, after 15 minutes. A send is now given 15 seconds, and
the same attempt is then sent again. Set `sendTimeoutMs` to change it.

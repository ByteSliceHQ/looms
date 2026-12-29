---
'@swirls/looms': patch
---

A run that is canceled or finishes no longer calls its finished children over and over. A snapshot
saved by 0.43.2 or earlier could still list a child that had settled before its launch was recorded.
Closing the run then asked that child to stop, the child reported back, and the report made the run
ask again, until the host refused the calls ("Subrequest depth limit exceeded" on Cloudflare) and
the wake failed. A run that waits for its children to close never finished canceling. Such children
are now dropped when the snapshot is loaded, and a wake asks each child to stop at most once.

---
'@swirls/looms': minor
---

A run store stops following a run when the host refuses its log with 401, because a request that carries no session is refused again however often it is sent. Its connection status is now `unauthorized`, and a new `onUnauthorized` option tells the host, which is where a page asks the person to sign in. The store follows the run again when something subscribes to it after the sign-in.

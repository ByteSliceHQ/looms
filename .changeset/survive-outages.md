---
'@swirls/looms': minor
---

Runs survive an outage of what they depend on.

- A send the effect transport refuses costs the effect none of its attempts. The same attempt is sent
  again with backoff for about an hour, for acknowledged transports such as Cloudflare Queues too.
  Before, three refused sends a second or two apart failed the run. Reject a dispatch with
  `EffectDispatchRefused` for a task the transport can never take, which fails the effect at once.
- Projectors are tried until they succeed, up to five minutes apart. Before, a run's projector gave
  up for good after eight failures, about two minutes. Runs given up on by an earlier version are
  delivered the next time their object wakes. Set `maxAttempts` to keep a limit.
- `LoomsDurableObject` takes a `projectorObserver`, told of each projector failure.
- A queue consumer keeps reporting a finished attempt for ten minutes, not half a second, so work that
  is done is not run again after a short outage. It also waits up to 30 seconds for an attempt's
  secrets, where one failed request used to fail the effect.
- `createQueuePullConsumer` takes `share: { key, max }`, which keeps one tenant from holding every
  slot of a queue that many share.

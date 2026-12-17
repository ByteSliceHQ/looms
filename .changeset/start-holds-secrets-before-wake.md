---
'@swirls/looms': patch
---

A started run now holds what its start supplied before anything can wake it. A start decided and sealed the run's secrets only after it appended the run, and sealing awaits. On a Durable Object with projectors, the append arms the alarm to fire at once, so the run could wake in that gap. Its first attempt then found nothing held, and a host that minted a credential ahead minted a second one. The start now decides and seals while it plans, and stores the result right after the append, with nothing that awaits in between. `RunSecrets` gains `prepareProvision`, which returns that write.

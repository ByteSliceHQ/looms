---
'@swirls/looms': patch
---

A Durable Object delivers its projectors while an alarm is still running a wake. A Durable Object
runs one alarm at a time, and delivery waited for the next one, so nothing committed during a long
in-process effect, such as an agent's model call, reached a projector until the effect was over.
An effect that waited on what a projector passes on never finished. Many deliveries asked for while
a projector is busy are now one delivery after it.

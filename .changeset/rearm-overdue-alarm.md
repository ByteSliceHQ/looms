---
'@swirls/looms': patch
---

A Durable Object recovers when the platform has lost its alarm. Storage can still report an alarm
the platform no longer holds, and an alarm already set for the right time was left alone, so nothing
fired, projectors were not delivered to, and a finished run could read as running for good. An alarm
that is past due is now set again the next time the object is called or its run is written to.

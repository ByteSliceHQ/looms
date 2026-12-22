---
'@swirls/looms': minor
---

Compaction no longer loses what an agent was asked to do. A model asked for a summary sometimes
carried on with the work instead, and its stray tool call was kept as the summary. The summary is
now asked for after the transcript, between `<summary>` tags, and an answer without one is asked for
once more. If that fails too, the user's messages and any earlier summary are kept as they were. An
earlier summary is no longer cut to 2,000 characters when the next one is made. A user message with
`report: true`, such as another agent's findings, does not take the place of the latest request.

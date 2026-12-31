# Examples

Small, self-contained scripts that show how to stand up a Looms runtime. `apps/demo` is a Bun host with the debugger turned on; start here if you want the minimal shape of each pattern.

| Script                                     | What it shows                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------- |
| [`echo-agent.ts`](./echo-agent.ts)         | `defineAgent` + `createLooms({ modules: [agent()] })`                      |
| [`workflow.ts`](./workflow.ts)             | DAG workflow with node deps and a child spawn                              |
| [`approval.ts`](./approval.ts)             | Human `gate()`, then `signal` a `decision`                                 |
| [`evaluator.ts`](./evaluator.ts)           | `defineEvaluator` scores a refund; a workflow branches                     |
| [`evaluator-live.ts`](./evaluator-live.ts) | Hosted TypeSafe Jev via `vercelEvaluator` (`AI_GATEWAY_API_KEY`)           |
| [`custom-module.ts`](./custom-module.ts)   | Domain events/effects/projections composed with a workflow                 |
| [`custom-thread.ts`](./custom-thread.ts)   | Custom thread kind via `createKind` + `m.thread`                           |
| [`schedule.ts`](./schedule.ts)             | A schedule run that starts another run when it fires                       |
| [`bot.ts`](./bot.ts)                       | Long-lived bot with rolling summary memory, delegation, and silent wakeups |

## Run

From the repo root (after `bun install`):

```bash
bun run --filter @looms/examples echo-agent
bun run --filter @looms/examples workflow
bun run --filter @looms/examples approval
bun run --filter @looms/examples evaluator
bun run --filter @looms/examples evaluator-live   # requires AI_GATEWAY_API_KEY
bun run --filter @looms/examples custom-module
bun run --filter @looms/examples custom-thread
bun run --filter @looms/examples schedule
bun run --filter @looms/examples bot

# or all of them:
bun run --filter @looms/examples all
```

Each script uses an in-memory store, prints a short summary, and exits.

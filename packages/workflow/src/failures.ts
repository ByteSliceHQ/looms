import { Option, Schema } from 'effect'

import { utf8JsonBytes, type JsonValue } from '@looms/core'

/**
 * Why a workflow step failed, as data: the step, its attempt, the words of the failure, the child
 * it ran when the child's failure is what failed it, and how each item ended for a map or fan-out.
 * A workflow's `runtime.thread.failed`, `runtime.child.settled` and `runtime.run.completed` events
 * carry it as `cause`, so a parent's failure holds its child's, however deeply they nest.
 */
export type WorkflowFailure = {
  /** The step of the workflow that failed. */
  readonly nodeId: string
  /** Which attempt of the step failed: above 1 when a retry policy ran it again. */
  readonly attempt: number
  /** What the failure said: the error the step threw, its effect's error, or its child's error. */
  readonly message: string
  /** The child the step ran, when that child's failure failed the step. */
  readonly child: WorkflowChildFailure | null
  /** How each item of a map or fan-out ended, when the step was one. */
  readonly items: WorkflowItemOutcomes | null
}

/** The child whose failure failed a step: how it was run, which item or iteration, and where. */
export type WorkflowChildFailure = {
  /** `spawn` for `ctx.spawn`, `map` for `ctx.map` and `ctx.fanout`, `loop` for `ctx.loop`. */
  readonly via: 'spawn' | 'map' | 'loop'
  /** The item's zero-based index for a map, the iteration's for a loop; null for a spawn. */
  readonly index: number | null
  /** The child's thread id. For a child run, the id the run was derived from. */
  readonly threadId: string
  /** The child's run id, when it ran as a run of its own; null for a child thread. */
  readonly runId: string | null
  /** `cancelled` when the child run was cancelled rather than failing. */
  readonly status: 'failed' | 'cancelled'
  /** The child's own failure, when the child is a workflow or another kind that records one. */
  readonly cause: WorkflowFailure | null
}

/** One failed item of a map or fan-out. */
export type WorkflowItemFailure = {
  readonly index: number
  readonly threadId: string
  readonly runId: string | null
  readonly message: string
  readonly cause: WorkflowFailure | null
}

/** One completed item of a map or fan-out and its output. */
export type WorkflowItemResult = {
  readonly index: number
  readonly output: JsonValue
}

/**
 * How the items of a failed map or fan-out ended. `results` and `failures` are kept in index order
 * up to a bound; `omittedResults` and `omittedFailures` count the rest.
 */
export type WorkflowItemOutcomes = {
  readonly total: number
  readonly completed: number
  readonly failed: number
  /** Items that had started and were cancelled when the step failed. */
  readonly cancelled: number
  /** Items that never started. */
  readonly notStarted: number
  readonly results: readonly WorkflowItemResult[]
  readonly omittedResults: number
  readonly failures: readonly WorkflowItemFailure[]
  readonly omittedFailures: number
}

/** The most item failures a step's failure keeps; the rest are counted. */
export const WORKFLOW_ITEM_FAILURES_KEPT = 20

/** The most UTF-8 bytes of item outputs a step's failure keeps; the rest are counted. */
export const WORKFLOW_ITEM_RESULTS_KEPT_BYTES = 64_000

export const WorkflowFailureSchema: Schema.Codec<WorkflowFailure> = Schema.Struct({
  nodeId: Schema.String,
  attempt: Schema.Finite,
  message: Schema.String,
  child: Schema.NullOr(
    Schema.Struct({
      via: Schema.Literals(['spawn', 'map', 'loop']),
      index: Schema.NullOr(Schema.Finite),
      threadId: Schema.String,
      runId: Schema.NullOr(Schema.String),
      status: Schema.Literals(['failed', 'cancelled']),
      cause: Schema.NullOr(
        Schema.suspend((): Schema.Codec<WorkflowFailure> => WorkflowFailureSchema),
      ),
    }),
  ),
  items: Schema.NullOr(
    Schema.Struct({
      total: Schema.Finite,
      completed: Schema.Finite,
      failed: Schema.Finite,
      cancelled: Schema.Finite,
      notStarted: Schema.Finite,
      results: Schema.Array(Schema.Struct({ index: Schema.Finite, output: Schema.Json })),
      omittedResults: Schema.Finite,
      failures: Schema.Array(
        Schema.Struct({
          index: Schema.Finite,
          threadId: Schema.String,
          runId: Schema.NullOr(Schema.String),
          message: Schema.String,
          cause: Schema.NullOr(
            Schema.suspend((): Schema.Codec<WorkflowFailure> => WorkflowFailureSchema),
          ),
        }),
      ),
      omittedFailures: Schema.Finite,
    }),
  ),
})

const decodeFailure = Schema.decodeUnknownOption(WorkflowFailureSchema)

/**
 * Reads a `cause` from a failure event (`runtime.thread.failed`, `runtime.child.settled`,
 * `runtime.run.completed`) as a workflow failure, or null when it is absent or another shape.
 */
export function readWorkflowFailure(cause: JsonValue | null | undefined): WorkflowFailure | null {
  return cause === null || cause === undefined ? null : Option.getOrNull(decodeFailure(cause))
}

/** A step's failure that names no child: the step threw, its effect failed, or a wait timed out. */
export function stepFailure(nodeId: string, attempt: number, message: string): WorkflowFailure {
  return { nodeId, attempt, message, child: null, items: null }
}

/**
 * A failure as it is kept inside another's item list: its own item outcomes reduced to their
 * counts, so failures nested through maps of maps stay bounded.
 */
export function withoutItemDetail(failure: WorkflowFailure | null): WorkflowFailure | null {
  if (failure === null || failure.items === null) {
    return failure
  }

  const { items } = failure

  return {
    ...failure,
    items: {
      ...items,
      results: [],
      omittedResults: items.omittedResults + items.results.length,
      failures: [],
      omittedFailures: items.omittedFailures + items.failures.length,
    },
  }
}

/** Builds the item outcomes of a failed map from what each item did, keeping each list bounded. */
export function itemOutcomes(args: {
  readonly total: number
  readonly started: number
  readonly outputs: { readonly [index: string]: JsonValue }
  readonly failures: readonly WorkflowItemFailure[]
}): WorkflowItemOutcomes {
  const completed = Object.keys(args.outputs).length

  const ordered = Object.entries(args.outputs)
    .map(([index, output]) => ({ index: Number(index), output }))
    .toSorted((a, b) => a.index - b.index)

  const results: WorkflowItemResult[] = []
  let bytes = 0

  for (const result of ordered) {
    bytes += utf8JsonBytes(result.output)

    if (bytes > WORKFLOW_ITEM_RESULTS_KEPT_BYTES) {
      break
    }

    results.push(result)
  }

  const failures = args.failures
    .toSorted((a, b) => a.index - b.index)
    .slice(0, WORKFLOW_ITEM_FAILURES_KEPT)
    .map((failure) => ({ ...failure, cause: withoutItemDetail(failure.cause) }))

  return {
    total: args.total,
    completed,
    failed: args.failures.length,
    cancelled: Math.max(0, args.started - completed - args.failures.length),
    notStarted: Math.max(0, args.total - args.started),
    results,
    omittedResults: completed - results.length,
    failures,
    omittedFailures: args.failures.length - failures.length,
  }
}

import { describe, expect, test } from 'bun:test'

import {
  itemOutcomes,
  readWorkflowFailure,
  stepFailure,
  WORKFLOW_ITEM_FAILURES_KEPT,
  WORKFLOW_ITEM_RESULTS_KEPT_BYTES,
  type WorkflowFailure,
  type WorkflowItemFailure,
} from './failures'

const itemFailure = (index: number, cause: WorkflowFailure | null = null): WorkflowItemFailure => ({
  index,
  threadId: `thread_${index}`,
  runId: null,
  message: `item ${index} refused`,
  cause,
})

describe('workflow failures', () => {
  test('keeps a bounded number of item failures and counts the rest', () => {
    const failures = Array.from({ length: WORKFLOW_ITEM_FAILURES_KEPT + 5 }, (_, index) =>
      itemFailure(index),
    ).toReversed()

    const outcomes = itemOutcomes({ total: 40, started: 30, outputs: {}, failures })

    expect(outcomes.failed).toBe(WORKFLOW_ITEM_FAILURES_KEPT + 5)
    expect(outcomes.failures).toHaveLength(WORKFLOW_ITEM_FAILURES_KEPT)
    expect(outcomes.failures[0]?.index).toBe(0)
    expect(outcomes.omittedFailures).toBe(5)
    expect(outcomes.cancelled).toBe(30 - WORKFLOW_ITEM_FAILURES_KEPT - 5)
    expect(outcomes.notStarted).toBe(10)
  })

  test('keeps item outputs in index order up to the byte bound', () => {
    const big = 'x'.repeat(WORKFLOW_ITEM_RESULTS_KEPT_BYTES / 4)
    const outputs = { '3': big, '0': big, '1': big, '2': big, '4': big }
    const outcomes = itemOutcomes({ total: 5, started: 5, outputs, failures: [] })

    expect(outcomes.completed).toBe(5)
    expect(outcomes.results.map((result) => result.index)).toEqual([0, 1, 2])
    expect(outcomes.omittedResults).toBe(2)
  })

  test('reduces a nested failure inside an item list to its counts', () => {
    const nested: WorkflowFailure = {
      ...stepFailure('inner', 1, 'inner refused'),
      items: itemOutcomes({
        total: 2,
        started: 2,
        outputs: { '0': 'ok' },
        failures: [itemFailure(1)],
      }),
    }

    const outcomes = itemOutcomes({
      total: 1,
      started: 1,
      outputs: {},
      failures: [itemFailure(0, nested)],
    })

    expect(outcomes.failures[0]?.cause?.items).toMatchObject({
      completed: 1,
      failed: 1,
      results: [],
      omittedResults: 1,
      failures: [],
      omittedFailures: 1,
    })
  })

  test('reads a cause as a workflow failure, and anything else as none', () => {
    const failure = stepFailure('charge', 2, 'card declined')

    expect(readWorkflowFailure(failure)).toEqual(failure)
    expect(readWorkflowFailure({ reason: 'other shape' })).toBeNull()
    expect(readWorkflowFailure(undefined)).toBeNull()
  })
})

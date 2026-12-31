import { Button, StatusBadge, useDebugger } from '@looms/debugger'
import { useProjection, useRunStore } from '@looms/react'
import { describeSpec } from '@looms/schedule'

import { botStatus } from '../projections'
import { cancelTurn, pause, restart, resume, stop } from '../signals'

export function BotView({ runId }: { runId: string }) {
  const { client, openRun } = useDebugger()
  const store = useRunStore(runId)
  const state = useProjection(store, botStatus)

  return (
    <div className="grid gap-3 text-xs">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">
          Bot · gen {state.generation}
          {state.revision ? ` · ${state.revision}` : ''} · {state.turns}{' '}
          {state.turns === 1 ? 'turn' : 'turns'}
        </span>
        <StatusBadge status={state.status} />
      </div>

      <p className="text-muted-foreground">
        Queued: {state.queuedCount} · Memory consolidations: {state.consolidations}
        {state.memoryFailures > 0 ? ` (${state.memoryFailures} failed)` : ''}
      </p>

      {state.error !== null ? <p className="text-destructive">{state.error}</p> : null}

      <div className="flex flex-wrap gap-1.5">
        {state.status === 'running' ? (
          <Button size="xs" variant="outline" onClick={() => void client.signal(runId, [pause()])}>
            Pause
          </Button>
        ) : null}
        {state.status === 'paused' ? (
          <Button size="xs" onClick={() => void client.signal(runId, [resume()])}>
            Resume
          </Button>
        ) : null}
        {state.status === 'running' || state.status === 'paused' ? (
          <Button size="xs" variant="outline" onClick={() => void client.signal(runId, [stop()])}>
            Stop
          </Button>
        ) : null}
        {state.status === 'stopped' || state.status === 'halted' ? (
          <Button size="xs" onClick={() => void client.signal(runId, [restart({})])}>
            Restart
          </Button>
        ) : null}
        {state.activeTurn !== null ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void client.signal(runId, [cancelTurn({ reason: 'debugger' })])}
          >
            Cancel turn
          </Button>
        ) : null}
      </div>

      {state.activeTurn !== null ? (
        <div className="grid gap-1 rounded border p-2">
          <span className="font-medium">
            Active turn #{state.activeTurn.turn} ({state.activeTurn.triggerKind})
          </span>
          {openRun ? (
            <button
              type="button"
              className="text-muted-foreground truncate text-left underline-offset-2 hover:underline"
              onClick={() => openRun(state.activeTurn?.runId ?? '')}
            >
              {state.activeTurn.runId}
            </button>
          ) : (
            <span className="text-muted-foreground truncate">{state.activeTurn.runId}</span>
          )}
        </div>
      ) : null}

      {state.delegations.length > 0 ? (
        <div className="grid gap-1">
          <span className="font-medium">Delegations ({state.delegations.length})</span>
          <ul className="grid gap-1">
            {state.delegations.map((item) => (
              <li key={item.id} className="flex items-center gap-2">
                <StatusBadge status={item.status} />
                <span className="min-w-0 flex-1 truncate">
                  {item.kind}: {item.title}
                </span>
                {item.loomsRunId && openRun ? (
                  <button
                    type="button"
                    className="text-muted-foreground shrink-0 underline-offset-2 hover:underline"
                    onClick={() => openRun(item.loomsRunId ?? '')}
                  >
                    open
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {state.watches.length > 0 ? (
        <div className="grid gap-1">
          <span className="font-medium">Watches ({state.watches.length})</span>
          <ul className="text-muted-foreground grid gap-1">
            {state.watches.map((watch) => (
              <li key={watch.id} className="truncate">
                {watch.label} · {describeSpec(watch.spec)}
                {watch.nextAt !== null ? ` · next ${formatInstant(watch.nextAt)}` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {state.recentTurns.length > 0 ? (
        <div className="grid gap-1">
          <span className="font-medium">Recent turns</span>
          <ul className="grid gap-1">
            {state.recentTurns.slice(0, 8).map((item) => (
              <li key={`${item.generation}:${item.turn}`} className="flex items-center gap-2">
                <span className="text-muted-foreground w-10 shrink-0">#{item.turn}</span>
                <span className="w-16 shrink-0">{item.status}</span>
                {item.runId && openRun ? (
                  <button
                    type="button"
                    className="truncate text-left underline-offset-2 hover:underline"
                    onClick={() => openRun(item.runId ?? '')}
                  >
                    {item.runId}
                  </button>
                ) : (
                  <span className="truncate">{item.error ?? item.triggerKind}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function formatInstant(at: number): string {
  return new Date(at).toISOString().replace('.000Z', 'Z')
}

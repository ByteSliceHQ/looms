export {
  createFetchHandler,
  describeRoute,
  handlesPath,
  type FetchHandlerOptions,
} from './server/fetch-handler'
export { isLoomsApiPath } from './server/http'
export { mountDebugger, type DebuggerMount } from './server/debugger-host'
export { runRouteInfo } from './server/run-route'
export {
  ACTOR_HEADER,
  authAllowed,
  authAllowedAs,
  authDenied,
  authView,
  authResponse,
  bearerAuth,
  defaultAuthorize,
  forwardedActorAuth,
  type AuthDecision,
  type AuthorizedAccess,
  type Authorize,
  type BearerTokens,
  type RouteAccess,
  type RouteInfo,
} from './server/auth'
export {
  grantAuth,
  issueRunGrant,
  grantSubprotocol,
  runGrantToken,
  verifyRunGrant,
  GrantError,
  type GrantAuthOptions,
  type GrantFailure,
  type RunGrant,
} from './server/grant'

export interface RunningServer {
  port: number
  stop: () => void
}

export type LoomsFetchResult = Response | null

export function serveHttp(
  fetchHandler: (req: Request) => Promise<Response | null>,
  options?: { port?: number; hostname?: string },
): RunningServer {
  const port = options?.port ?? 8787
  const hostname = options?.hostname ?? '0.0.0.0'

  const server = Bun.serve({
    port,
    hostname,
    idleTimeout: 0,
    fetch(req, srv) {
      srv.timeout(req, 0)
      return fetchHandler(req).then(
        (result) => result ?? new Response('Not Found', { status: 404 }),
      )
    },
  })

  return {
    port: server.port ?? port,
    stop: () => server.stop(true),
  }
}

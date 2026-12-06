/**
 * Routes and wire payloads shared verbatim by the Host routes and the browser
 * half (`src/client-prompt.ts`). Browser-safe: constants and types only.
 *
 * The Host registers each absolute pathname on the composition's web server;
 * the page addresses the document-relative form of the same path.
 */

const ROUTES = '/dsh-codegraph'

/** Route reporting whether a Session's project holds an index. */
export const STATUS_PATH = `${ROUTES}/status`
/** Document-relative form of {@link STATUS_PATH}. */
export const STATUS_ROUTE = STATUS_PATH.slice(1)
/** Route creating the index of a Session's project. */
export const INIT_PATH = `${ROUTES}/init`
/** Document-relative form of {@link INIT_PATH}. */
export const INIT_ROUTE = INIT_PATH.slice(1)

/** Answer of the status route. */
export interface StatusResponse {
  /** Whether the project of the Session holds at least one index. */
  readonly indexed: boolean
}

/** Answer of the init route; a failure carries its reason. */
export interface InitResponse {
  readonly ok: boolean
  readonly message?: string
}

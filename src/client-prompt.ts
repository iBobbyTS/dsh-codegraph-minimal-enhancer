/**
 * Decision logic of the browser prompt that offers to create a missing index.
 *
 * Free of React and DOM globals: the two Host routes and the mute memory are
 * reached through small injected surfaces, so the decisions are testable in
 * Node. `src/client.ts` renders what this module publishes.
 *
 * @module dsh-codegraph/client-prompt
 */

import { INIT_ROUTE, STATUS_ROUTE, type InitResponse, type StatusResponse } from './shared.ts'

/** Storage key of the projects the user asked not to be reminded about. */
export const MUTE_KEY = 'dsh-codegraph.mutedProjects'
const LOG_PREFIX = '[dsh-codegraph]'

/** Settled route call; the adapter folds a transport failure into the error branch. */
export type RemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** The two Host routes the prompt calls. */
export interface InitRemote {
  /** Whether the project of the Session holds an index. */
  status(sessionId: string): Promise<RemoteResult<StatusResponse>>
  /** Create the index of the Session's project; the Host names a failure. */
  init(sessionId: string): Promise<RemoteResult<InitResponse>>
}

/** `fetch` as the page provides it; injected so the adapter is testable in Node. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * Call the plugin's two routes on the Host's web server.
 *
 * The page is same-origin with the Host, so its requests carry the login
 * credential every Host call carries and pass the same Host/Origin fence. A
 * refused or malformed answer lands in the error branch; only a network
 * failure rejects, which the prompt reports as an unreachable Harness.
 *
 * @param fetcher - the page's `fetch`.
 * @returns the routes as typed methods.
 */
export function createHttpRemote(fetcher: Fetcher = (input, init) => fetch(input, init)): InitRemote {
  const call = async <T>(route: string, init: RequestInit | undefined, accept: (value: unknown) => T | undefined): Promise<RemoteResult<T>> => {
    const response = await fetcher(route, init)
    if (!response.ok) {
      return { ok: false, error: { code: `http/${response.status}`, message: await response.text() } }
    }
    let value: unknown
    try {
      value = await response.json()
    } catch {
      value = undefined
    }
    const accepted = accept(value)
    return accepted === undefined
      ? { ok: false, error: { code: 'dsh-codegraph/bad-response', message: `unexpected answer from ${route}` } }
      : { ok: true, value: accepted }
  }
  return {
    status: sessionId => call(`${STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, { headers: { accept: 'application/json' } }, value =>
      isRecord(value) && typeof value.indexed === 'boolean' ? { indexed: value.indexed } : undefined),
    init: sessionId => call(INIT_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    }, value => {
      if (!isRecord(value) || typeof value.ok !== 'boolean') return undefined
      const text = typeof value.message === 'string' ? value.message : undefined
      return text === undefined ? { ok: value.ok } : { ok: value.ok, message: text }
    }),
  }
}

/** The part of Web Storage the mute memory needs. */
export interface MuteStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** What the overlay entry shows; `seq` keys the banner so a re-show restarts its cycle. */
export type Notice =
  | { readonly kind: 'prompt'; readonly seq: number; readonly sessionId: string; readonly project: string }
  | { readonly kind: 'creating'; readonly seq: number; readonly project: string }
  | { readonly kind: 'created'; readonly seq: number }
  | { readonly kind: 'failed'; readonly seq: number; readonly message: string }

/** Bare observable the renderer binds to a `use<Name>` selector hook. */
export interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** The one prompt state behind the browser entries. */
export interface PromptSource {
  /** Current notice, or null while nothing shows. */
  readonly observable: Observable<Notice | null>
  /**
   * Ask the Host whether to prompt for a session. A blank session is asked on
   * every visit; a conversation that has started at most once per activation.
   */
  readonly check: (sessionId: string, cwd: string | undefined, blank: boolean) => void
  /** Create the index for the prompted session and publish the outcome. */
  readonly confirm: () => Promise<void>
  /** Close the prompt; the next session may ask again. */
  readonly decline: () => void
  /** Remember the prompted project and close the prompt. */
  readonly mute: () => void
}

/** Projects the user asked not to be reminded about; an unreadable store reads as none. */
export function mutedProjects(storage: MuteStorage | undefined): string[] {
  let raw: string | null
  try {
    raw = storage?.getItem(MUTE_KEY) ?? null
  } catch {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function muteProject(storage: MuteStorage | undefined, project: string): void {
  if (storage === undefined) return
  try {
    storage.setItem(MUTE_KEY, JSON.stringify([...new Set([...mutedProjects(storage), project])]))
  } catch (error: unknown) {
    console.error(LOG_PREFIX, 'could not remember the muted project', error)
  }
}

/** Await a route call; only a local assembly fault rejects, which leaves the outcome unknown. */
async function settle<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch (error: unknown) {
    console.error(LOG_PREFIX, 'route call failed before reaching the Harness', error)
    return undefined
  }
}

/**
 * Create the prompt state for one plugin activation.
 *
 * The Host's answer about the project already encodes whether an index is
 * missing, so no filesystem fact is duplicated here. A blank session — the
 * "new session" page, which the Host reuses for every "new session" of a
 * project — is asked on every visit; a conversation that has started is asked
 * once per activation. A muted project, a failed status call, or an indexed
 * project publishes nothing.
 *
 * @param remote - the plugin's two Host routes.
 * @param storage - where the muted projects persist; undefined disables muting.
 * @returns the observable notice and the actions the entries call.
 */
export function createPromptSource(remote: InitRemote, storage: MuteStorage | undefined): PromptSource {
  let notice: Notice | null = null
  let seq = 0
  const listeners = new Set<() => void>()
  /** Session whose prompt or creation is on screen; a repeated visit of it changes nothing. */
  let shownFor: string | undefined
  /** Sessions already asked; once one has started it is not asked again on this page. */
  const asked = new Set<string>()
  const publish = (next: Notice | null): void => {
    if (next?.kind === 'prompt') shownFor = next.sessionId
    else if (next?.kind !== 'creating') shownFor = undefined
    notice = next
    for (const listener of listeners) listener()
  }

  const check = (sessionId: string, cwd: string | undefined, blank: boolean): void => {
    if (shownFor === sessionId || (!blank && asked.has(sessionId))) return
    asked.add(sessionId)
    const project = cwd ?? sessionId
    if (mutedProjects(storage).includes(project)) return
    void settle(() => remote.status(sessionId)).then(status => {
      if (status === undefined || !status.ok) {
        console.error(LOG_PREFIX, `could not read the index state of session ${sessionId}; no index prompt is shown`, status === undefined ? undefined : status.error)
        return
      }
      if (status.value.indexed) return
      publish({ kind: 'prompt', seq: ++seq, sessionId, project })
    })
  }

  const decline = (): void => { publish(null) }

  const mute = (): void => {
    if (notice?.kind === 'prompt') muteProject(storage, notice.project)
    publish(null)
  }

  const confirm = async (): Promise<void> => {
    if (notice?.kind !== 'prompt') return
    const { sessionId, project } = notice
    publish({ kind: 'creating', seq: ++seq, project })
    const created = await settle(() => remote.init(sessionId))
    if (created === undefined) {
      publish({ kind: 'failed', seq: ++seq, message: 'the Harness could not be reached' })
    } else if (!created.ok) {
      publish({ kind: 'failed', seq: ++seq, message: `${created.error.code}: ${created.error.message}` })
    } else if (!created.value.ok) {
      publish({ kind: 'failed', seq: ++seq, message: created.value.message ?? 'the Host reported an error' })
    } else {
      publish({ kind: 'created', seq: ++seq })
    }
  }

  return {
    observable: {
      getSnapshot: () => notice,
      subscribe: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    check,
    confirm,
    decline,
    mute,
  }
}

/**
 * Decision logic of the browser prompt that offers to create a missing index.
 *
 * Free of React and DOM globals: the two `remote.commands` calls and the
 * mute memory are reached through small injected surfaces, so the decisions
 * are testable in Node. `src/client.ts` renders what this module publishes.
 *
 * @module dsh-codegraph/client-prompt
 */

/** Command the Host offers while the project has no index. */
export const INIT_COMMAND = 'codegraph-init'
/** Storage key of the projects the user asked not to be reminded about. */
export const MUTE_KEY = 'dsh-codegraph.mutedProjects'
const LOG_PREFIX = '[dsh-codegraph]'

/** Settled Remote call; the Host folds a transport failure into the error branch. */
export type RemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** The two `remote.commands` methods the prompt calls. */
export interface CommandsRemote {
  list(sessionId: string): Promise<RemoteResult<readonly { readonly name: string }[]>>
  execute(sessionId: string, line: string, attachments: readonly never[]): Promise<RemoteResult<{ readonly result: { readonly kind: 'success' | 'error'; readonly text?: string } } | undefined>>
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
  /** Run the init command for the prompted session and publish its outcome. */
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

/** Await a Remote call; only a local assembly fault rejects, which leaves the outcome unknown. */
async function settle<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch (error: unknown) {
    console.error(LOG_PREFIX, 'command call failed before reaching the Harness', error)
    return undefined
  }
}

/**
 * Create the prompt state for one plugin activation.
 *
 * The Host's command list already encodes whether the project lacks an index,
 * so no filesystem fact is duplicated here. A blank session — the "new session"
 * page, which the Host reuses for every "new session" of a project — is asked
 * on every visit; a conversation that has started is asked once per activation.
 * A muted project, a failed list call, or a session without the command
 * publishes nothing.
 *
 * @param commands - the Host's command Remote.
 * @param storage - where the muted projects persist; undefined disables muting.
 * @returns the observable notice and the actions the entries call.
 */
export function createPromptSource(commands: CommandsRemote, storage: MuteStorage | undefined): PromptSource {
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
    void settle(() => commands.list(sessionId)).then(listed => {
      if (listed === undefined || !listed.ok) {
        console.error(LOG_PREFIX, `could not read the command list of session ${sessionId}; no index prompt is shown`, listed === undefined ? undefined : listed.error)
        return
      }
      if (!listed.value.some(command => command.name === INIT_COMMAND)) return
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
    const executed = await settle(() => commands.execute(sessionId, `/${INIT_COMMAND}`, []))
    if (executed === undefined) {
      publish({ kind: 'failed', seq: ++seq, message: 'the Harness could not be reached' })
    } else if (!executed.ok) {
      publish({ kind: 'failed', seq: ++seq, message: `${executed.error.code}: ${executed.error.message}` })
    } else if (executed.value === undefined) {
      // No such command: the Host stopped offering it because an index appeared meanwhile.
      publish(null)
    } else {
      const { result } = executed.value
      publish(result.kind === 'success'
        ? { kind: 'created', seq: ++seq }
        : { kind: 'failed', seq: ++seq, message: result.text ?? 'the command reported an error' })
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

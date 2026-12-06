/**
 * Creating a CodeGraph index on the user's request.
 *
 * Host-free at runtime: processes run and the ignore file is reached through
 * the small surfaces in {@link InitSurfaces}, so the flow is testable with
 * fakes and the Host half only wires `ctx.subprocess` and `ctx.fs` to them.
 *
 * @module dsh-codegraph/codegraph-init
 */

/** Ignore file that keeps the index directory out of Git. */
export const IGNORE_FILE = '.gitignore'
/** Directory a CodeGraph index lives in; the same name as {@link codegraph-indexes#INDEX_DIRECTORY}. */
export const IGNORE_ENTRY = '.codegraph'
/** Message of the commit that records an updated ignore file. */
export const COMMIT_MESSAGE = 'chore: ignore .codegraph'

/** Exit facts and output of one finished command. */
export interface CommandOutcome {
  /** Exit code; null when the process died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal name; null after a normal exit. */
  readonly signal: string | null
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
}

/** Run one argv in a directory; rejects when the program cannot start. */
export type CommandRunner = (
  argv: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<CommandOutcome>

/** What the flow may do outside its own process. */
export interface InitSurfaces {
  /** Run a command; `argv[0]` is resolved by the caller. */
  readonly run: CommandRunner
  /** Current ignore file text, or undefined when the project has none. */
  readonly readIgnore: () => Promise<string | undefined>
  /** Replace the ignore file with the given content. */
  readonly writeIgnore: (content: string) => Promise<void>
}

/** Whether the ignore file was created, extended, already sufficient, or could not be written. */
export type IgnoreChange = 'created' | 'updated' | 'unchanged' | 'failed'

/** What became of the commit that records the ignore file. */
export type CommitOutcome =
  | { readonly kind: 'committed'; readonly hash: string }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string }

/** The index exists after this flow ran. */
export interface InitSuccess {
  readonly kind: 'created'
  /** How the ignore file ended up. */
  readonly ignore: IgnoreChange
  /** Why the ignore file could not be written; present only for a failed change. */
  readonly ignoreError?: string
  /** Whether a commit records the ignore file. */
  readonly commit: CommitOutcome
}

/** `codegraph init` did not produce an index. */
export interface InitFailure {
  readonly kind: 'failed'
  /** The exit status and the captured output that explains it. */
  readonly reason: string
}

export type InitOutcome = InitSuccess | InitFailure

/** Whether one ignore-file line already ignores the index directory. */
export function ignoresIndex(line: string): boolean {
  const trimmed = line.trim()
  return trimmed === '.codegraph' || trimmed === '/.codegraph' || trimmed === '.codegraph/' || trimmed === '/.codegraph/'
}

/** A new ignore file content and whether it creates the file. */
export interface GitignorePlan {
  readonly content: string
  readonly created: boolean
}

/**
 * Extend an ignore file so it ignores the index directory.
 *
 * The entry is appended after the existing rules in the file's own line
 * endings; a file that already ignores the directory needs no change.
 *
 * @param current - current content, or undefined when the file is absent.
 * @returns the content to write, or undefined when the file is already sufficient.
 */
export function planGitignore(current: string | undefined): GitignorePlan | undefined {
  const eol = current?.includes('\r\n') === true ? '\r\n' : '\n'
  if (current === undefined) return { content: `${IGNORE_ENTRY}${eol}`, created: true }
  if (current.split(/\r?\n/u).some(ignoresIndex)) return undefined
  const separator = current.length === 0 || current.endsWith('\n') ? '' : eol
  return { content: `${current}${separator}${IGNORE_ENTRY}${eol}`, created: false }
}

function tail(text: string, maxBytes = 2000): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxBytes) return trimmed
  return `…${trimmed.slice(-maxBytes)}`
}

function describeExit(outcome: CommandOutcome): string {
  return outcome.exitCode === null ? `signal ${outcome.signal ?? 'unknown'}` : `code ${outcome.exitCode}`
}

/** End a reported reason with a period unless it already has one. */
function sentence(text: string): string {
  return /[.!?]\s*$/u.test(text) ? text : `${text}.`
}

/** Text shown for the outcome of one command. */
function failure(command: string, outcome: CommandOutcome): string {
  const output = tail(`${outcome.stderr}\n${outcome.stdout}`.trim())
  return output.length === 0 ? `${command} exited with ${describeExit(outcome)}` : `${command} exited with ${describeExit(outcome)}: ${output}`
}

async function updateIgnore(surfaces: InitSurfaces): Promise<{ readonly change: IgnoreChange; readonly error?: string }> {
  try {
    const plan = planGitignore(await surfaces.readIgnore())
    if (plan === undefined) return { change: 'unchanged' }
    await surfaces.writeIgnore(plan.content)
    return { change: plan.created ? 'created' : 'updated' }
  } catch (error: unknown) {
    return { change: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}

async function commitIgnore(run: CommandRunner, cwd: string, signal?: AbortSignal): Promise<CommitOutcome> {
  const repository = await run(['git', 'rev-parse', '--is-inside-work-tree'], cwd, signal)
  if (repository.exitCode !== 0 || repository.stdout.trim() !== 'true') {
    return { kind: 'skipped', reason: `${cwd} is not inside a Git work tree` }
  }
  const add = await run(['git', 'add', '--', IGNORE_FILE], cwd, signal)
  if (add.exitCode !== 0) return { kind: 'failed', reason: failure('git add', add) }
  const commit = await run(['git', 'commit', '-m', COMMIT_MESSAGE, '--', IGNORE_FILE], cwd, signal)
  if (commit.exitCode !== 0) {
    // A file Git itself ignores, or one unchanged on disk, leaves nothing to record.
    if (/nothing to commit/iu.test(`${commit.stdout}\n${commit.stderr}`)) return { kind: 'skipped', reason: 'nothing to commit' }
    return { kind: 'failed', reason: failure('git commit', commit) }
  }
  const head = await run(['git', 'rev-parse', '--short', 'HEAD'], cwd, signal)
  return { kind: 'committed', hash: head.exitCode === 0 ? head.stdout.trim() : 'unknown' }
}

/**
 * Create the index in a project directory, then keep it out of Git.
 *
 * `codegraph init` runs non-interactively with the project path as its
 * argument. Once it succeeded the ignore file is extended with the index
 * directory and, inside a Git work tree, that one file is committed; a
 * failure after the index exists is reported without undoing the index.
 *
 * @param surfaces - processes and the ignore file.
 * @param project - the CodeGraph executable and the project directory.
 * @param signal - cancels every command still running.
 * @returns what was created and recorded, or why the index was not.
 */
export async function initProject(
  surfaces: InitSurfaces,
  project: { readonly command: readonly string[]; readonly cwd: string },
  signal?: AbortSignal,
): Promise<InitOutcome> {
  const { cwd } = project
  signal?.throwIfAborted()
  // A signal that fires here stops the registry from awaiting this handler, so the
  // outcome below is only reached by a process that settled on its own.
  const init = await surfaces.run([...project.command, 'init', '--yes', cwd], cwd, signal)
  if (init.exitCode !== 0) return { kind: 'failed', reason: failure('codegraph init', init) }
  const ignore = await updateIgnore(surfaces)
  const commit = ignore.change === 'unchanged'
    ? { kind: 'skipped', reason: 'the ignore file already ignored the index directory' } as const
    : ignore.change === 'failed'
      ? { kind: 'skipped', reason: 'the ignore file was not updated' } as const
      : await commitIgnore(surfaces.run, cwd, signal)
  return {
    kind: 'created',
    ignore: ignore.change,
    ...(ignore.error === undefined ? {} : { ignoreError: ignore.error }),
    commit,
  }
}

/**
 * Text the user reads for one outcome.
 *
 * @param outcome - what {@link initProject} reports.
 * @param cwd - the project directory the index lives in.
 * @returns one paragraph that names every step and its result.
 */
export function renderInitResult(outcome: InitOutcome, cwd: string): string {
  if (outcome.kind === 'failed') return `CodeGraph index was not created: ${outcome.reason}`
  const parts = [`CodeGraph index created in ${cwd}.`]
  parts.push(outcome.ignore === 'created'
    ? `${IGNORE_FILE} created.`
    : outcome.ignore === 'updated'
      ? `${IGNORE_FILE} updated.`
      : outcome.ignore === 'unchanged'
        ? `${IGNORE_FILE} already ignored ${IGNORE_ENTRY}.`
        : `${IGNORE_FILE} could not be updated: ${sentence(outcome.ignoreError ?? 'unknown error')}`)
  if (outcome.commit.kind === 'committed') {
    parts.push(`Committed ${IGNORE_FILE} as ${outcome.commit.hash} ("${COMMIT_MESSAGE}").`)
  } else if (outcome.commit.kind === 'skipped') {
    parts.push(`No commit: ${outcome.commit.reason}.`)
  } else {
    parts.push(`Commit failed: ${outcome.commit.reason}`)
  }
  return parts.join(' ')
}

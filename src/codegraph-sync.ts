/**
 * Bringing every known CodeGraph index up to date in the background.
 *
 * CodeGraph syncs an index by itself only while one of its processes has the
 * project open (an MCP session that was given `projectPath`, or a daemon). An
 * index nobody has open stays as it was. So after a conversation round the
 * Host runs `codegraph sync` once for each indexed directory it knows, one at
 * a time and off the agent's path. The CLI takes the index's own short-lived
 * lock, so this stays correct next to a session that is watching the project.
 *
 * Host-free at runtime: directories are found through a scan callback and
 * processes are started through {@link SyncRunner}, so the logic is testable
 * with fakes; the Host half wires `ctx.fs` and `ctx.subprocess` to them.
 *
 * @module dsh-codegraph/codegraph-sync
 */

import { resolve } from 'node:path'
import type { IndexScan } from './codegraph-indexes.ts'
import type { CommandOutcome } from './codegraph-init.ts'

/** Absolute directory of every index a scan found under one project directory. */
export function indexRoots(project: string, scan: IndexScan): string[] {
  return scan.indexes.map(index => (index === './' ? project : resolve(project, index)))
}

/** How the index roots under project directories are found. */
export interface SyncScan {
  /** Find the indexes under one project directory; undefined when it cannot be listed. */
  readonly scan: (project: string, signal?: AbortSignal) => Promise<IndexScan | undefined>
  /** Give up on one project directory after this long, so an unmounted volume cannot stall the rest. */
  readonly timeoutMs: number
}

/**
 * Every indexed directory under the given project directories, each once and sorted.
 *
 * A project that is missing, unreadable, or slow contributes nothing: the
 * Harness lists workspaces whose directory may be gone, and the next round
 * asks again.
 *
 * @param projects - project directories to look under.
 * @param deps - the scan and its patience.
 * @param signal - cancels the whole lookup.
 * @returns absolute index directories in order.
 */
export async function collectSyncRoots(projects: Iterable<string>, deps: SyncScan, signal?: AbortSignal): Promise<string[]> {
  const roots = new Set<string>()
  await Promise.all([...new Set(projects)].map(async project => {
    const limit = AbortSignal.timeout(deps.timeoutMs)
    const control = signal === undefined ? limit : AbortSignal.any([signal, limit])
    if (control.aborted) return
    // The scan is expected to honour the signal; the race keeps a provider that
    // cannot (an unmounted volume) from holding the pass.
    const abandoned = new Promise<undefined>(done => { control.addEventListener('abort', () => { done(undefined) }, { once: true }) })
    const scan = await Promise.race([
      deps.scan(project, control).catch(() => undefined),
      abandoned,
    ])
    if (signal?.aborted) return
    for (const root of indexRoots(project, scan ?? { indexes: [] })) roots.add(resolve(root))
  }))
  return [...roots].sort()
}

/** Start one `codegraph sync` in an index directory; rejects when the CLI cannot start. */
export type SyncRunner = (
  argv: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<CommandOutcome>

/** What a pass may do outside its own process. */
export interface SyncSurfaces {
  /** CodeGraph CLI, already resolved to a path the Host can start. */
  readonly command: string
  readonly run: SyncRunner
  /** Terminate one sync that has not finished after this long. */
  readonly timeoutMs: number
  /** Told what became of each index as soon as it is known: the files synced, or why it could not be. */
  readonly onResult?: (line: string) => void
}

/** An index whose sync changed files. */
export interface SyncedIndex {
  readonly root: string
  readonly files: number
}

/** An index the CLI could not bring up to date. */
export interface SyncFailure {
  readonly root: string
  readonly reason: string
}

/** What became of the indexes a pass went through. */
export interface SyncReport {
  /** Indexes the pass got through; fewer than the number of roots when it was cancelled. */
  readonly attempted: number
  /** Indexes whose sync changed files. */
  readonly updated: readonly SyncedIndex[]
  readonly failed: readonly SyncFailure[]
}

/**
 * Files a finished sync says it changed: 0 when the index was already current,
 * undefined when the output does not say (a changed CLI, or a killed run).
 */
export function syncedFiles(stdout: string): number | undefined {
  const match = /Synced ([\d,]+) changed files/u.exec(stdout)
  if (match !== null) return Number(match[1].replaceAll(',', ''))
  return /Already up to date/u.test(stdout) ? 0 : undefined
}

/** The one line that explains how a sync ended without success. */
function failure(outcome: CommandOutcome, timedOut: boolean, timeoutMs: number): string {
  if (outcome.exitCode === null) {
    return timedOut ? `no result within ${timeoutMs} ms` : `terminated by ${outcome.signal ?? 'a signal'}`
  }
  const detail = outcome.stderr.trim().split('\n').pop()?.trim() ?? ''
  return detail === '' ? `exit code ${outcome.exitCode}` : `exit code ${outcome.exitCode}: ${detail.slice(-400)}`
}

/**
 * Sync each index directory in turn with `codegraph sync`.
 *
 * One at a time, so a round that ends during a large multi-agent run costs one
 * series of short processes rather than a burst. Each index is attempted
 * whatever happened to the one before it, and each gets its own deadline: a
 * sync that cannot finish is terminated, leaving the index at its last
 * committed state, and reported like any other failure.
 *
 * @param roots - absolute index directories.
 * @param deps - the CLI and its patience.
 * @param signal - cancels the pass; a cancelled pass reports nothing about the
 *   command it was waiting for.
 * @returns what became of each directory.
 */
export async function syncIndexes(roots: readonly string[], deps: SyncSurfaces, signal?: AbortSignal): Promise<SyncReport> {
  let attempted = 0
  const updated: SyncedIndex[] = []
  const failed: SyncFailure[] = []
  for (const root of roots) {
    if (signal?.aborted) break
    const limit = new AbortController()
    const timer = setTimeout(() => { limit.abort() }, deps.timeoutMs)
    timer.unref()
    const control = signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal])
    try {
      const outcome = await deps.run([deps.command, 'sync', root], root, control)
      if (signal?.aborted) break
      attempted++
      if (outcome.exitCode !== 0) {
        const reason = failure(outcome, limit.signal.aborted, deps.timeoutMs)
        failed.push({ root, reason })
        deps.onResult?.(`${root}: ${reason}`)
        continue
      }
      const files = syncedFiles(outcome.stdout)
      // An output the CLI did not state is counted as current: the sync succeeded.
      if (files !== undefined && files > 0) {
        updated.push({ root, files })
        deps.onResult?.(`${root}: ${files} files synced`)
      }
    } catch (error: unknown) {
      if (signal?.aborted) break
      attempted++
      const reason = error instanceof Error ? error.message : String(error)
      failed.push({ root, reason })
      deps.onResult?.(`${root}: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  }
  return { attempted, updated, failed }
}

/** Runs one job each time a burst of requests has settled. */
export interface SettledRunner {
  /** Ask for a run; the first request starts the settle window and later ones join it. */
  request(): void
}

export interface SettledRunnerOptions {
  /** Quiet window between a request and the run it schedules. */
  readonly delayMs: number
  /** Ends the runner: a scheduled run is dropped and a running one is left to its own cancellation. */
  readonly signal?: AbortSignal
}

/**
 * Coalesce a burst of notifications into runs of one job.
 *
 * The job starts once the window has passed without a *new* run being needed;
 * requests that arrive while it runs queue exactly one more, because whatever
 * they describe happened after that run began. The job reports its own
 * failures; a rejection only ends that run.
 *
 * @param run - the job.
 * @param options - the settle window and the runner's lifetime.
 * @returns the handle the notifications call.
 */
export function createSettledRunner(run: () => Promise<void>, options: SettledRunnerOptions): SettledRunner {
  let timer: NodeJS.Timeout | undefined
  let running = false
  let again = false
  const request = (): void => {
    if (options.signal?.aborted) return
    if (running) {
      again = true
      return
    }
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      running = true
      void run().catch(() => {}).finally(() => {
        running = false
        if (!again || options.signal?.aborted) return
        again = false
        request()
      })
    }, options.delayMs)
    timer.unref()
  }
  options.signal?.addEventListener('abort', () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }, { once: true })
  return { request }
}

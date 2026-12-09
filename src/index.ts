/**
 * CodeGraph index context for DeepSeek Harness sessions.
 *
 * Each step announces the CodeGraph indexes under the session's project
 * directory (the root plus its direct subdirectories) unless the model-visible
 * history already carries the current announcement. A new session, a compacted
 * context, and a changed index set therefore each receive it exactly once.
 * Projects without any index lose `codegraph_explore` from the agent's tools and
 * the server's `### MCP server` instructions from the system prompt; host
 * filesystem watchers keep that decision current while sessions stay open.
 *
 * Such a project is also offered, through two routes on the composition's web
 * server that the connection service fences like every other browser call: one
 * reports whether a session's project holds an index, the other creates it
 * there. The Web half asks the user with a transient prompt and calls them;
 * no command or tool is added to the session.
 *
 * A round that ends may have left edits in the indexes of its session's project.
 * CodeGraph only syncs an index while one of its own processes has the project
 * open, so once the endings settle the plugin runs `codegraph sync` for every
 * index under each ended round's project, one at a time and off the agent's path.
 * A pass that updated or failed an index is reported in the host's job list,
 * where the Host shows background work, so that its result can be seen.
 *
 * @module dsh-codegraph
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import Schema from '@deepseek-ai/schemastery'
import {
  IGNORE_FILE,
  initProject,
  renderInitResult,
  type CommandRunner,
} from './codegraph-init.ts'
import {
  planInjection,
  RESOURCE_SERVERS_SECTION,
  scanIndexes,
  serverSectionName,
  SOURCE_KIND,
  visibleContextText,
  withoutResourceServer,
  withoutSection,
  type DirectoryProbe,
  type IndexScan,
} from './codegraph-indexes.ts'
import { collectSyncRoots, createSettledRunner, syncIndexes, type SyncReport } from './codegraph-sync.ts'
import { INIT_PATH, STATUS_PATH, type InitResponse, type StatusResponse } from './shared.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** CodeGraph index roots announced for the session's project; a later announcement supersedes an earlier one. */
    'codegraph-indexes': { kind: 'codegraph-indexes' } & ContextFormed
  }
}

export const name = 'dsh-codegraph'
/** Services the plugin reads: agent registry, tool registry, filesystem provider, session directories, and prompt assembly. */
export const inject = ['agents', 'tools', 'fs', 'workingDirectory', 'systemPrompt']

export interface Config {
  /** Registered name of the CodeGraph exploration tool that unindexed projects lose. */
  toolName?: string
  /** MCP server alias whose `### MCP server` instructions unindexed projects lose as well. */
  serverName?: string
  /** Watch project directories so index changes reach open sessions; otherwise they apply when an agent is created. */
  watch?: boolean
  /** CodeGraph CLI that creates and syncs the index; an absolute path when the Harness process cannot find it on PATH. */
  codegraphCommand?: string
  /** Run `codegraph sync` for every indexed directory the Harness knows in the background after each conversation round. */
  syncAfterRound?: boolean
}

export const Config = Schema.object({
  toolName: Schema.string().default('mcp__codegraph__codegraph_explore')
    .description('Registered name of the CodeGraph exploration tool that unindexed projects lose'),
  serverName: Schema.string().default('codegraph')
    .description('MCP server alias whose "### MCP server" instructions unindexed projects lose as well'),
  watch: Schema.boolean().default(true)
    .description('Watch project directories so index changes reach open sessions'),
  codegraphCommand: Schema.string().default('codegraph')
    .description('CodeGraph CLI that creates and syncs the index; an absolute path when the Harness process cannot find it on PATH'),
  syncAfterRound: Schema.boolean().default(true)
    .description('Sync every indexed directory the Harness knows in the background after each conversation round'),
})

/** Reason a stale call of the hidden tool receives. */
const HIDDEN_TOOL_REASON = 'CodeGraph exploration is unavailable: this project has no .codegraph index.'
/** Burst coalescing before a watcher notification re-reads a project. */
const RESCAN_DELAY_MS = 100
/** Output kept per stream of a command the init flow runs, for the text that reports a failure. */
const COMMAND_OUTPUT_BYTES = 16 * 1024
/** Grace period a spawned command receives to exit after a termination signal. */
const COMMAND_GRACE_MS = 5000
/** Quiet window after a round ends before the background sync starts, so endings that arrive together make one pass. */
const SYNC_SETTLE_MS = 2000
/** Time one project directory gets to list its indexes; an unmounted volume must not stall the pass. */
const SYNC_SCAN_TIMEOUT_MS = 5000
/** Ceiling for one `codegraph sync`; a run that cannot finish in it is terminated and reported. */
const SYNC_TIMEOUT_MS = 10 * 60 * 1000
/** Request bodies of the routes are tiny JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024
/** Directories under the user's home where user-installed CLIs commonly live. */
const USER_BIN_DIRECTORIES = ['.local/bin', '.cargo/bin', 'go/bin']
/** System-wide directories outside the PATH a GUI-launched process inherits. */
const SYSTEM_BIN_DIRECTORIES = ['/opt/homebrew/bin', '/usr/local/bin']
/** How long a reported record gets to settle; its work is done, so this only bounds a registry slow to mark it. */
const REPORT_SETTLE_WAIT_MS = 5000

/** The job a reported sync pass registers as in the host's job list. */
const SYNC_JOB = { kind: 'codegraph', label: 'sync indexes' } as const

/** The part of the host's background-job registry the plugin uses: `ctx.jobs` where the composition provides one. */
interface JobRegistry {
  start(spec: {
    readonly kind: string
    readonly label: string
    /** The live session the job belongs to and whose conversation lists it; the registry refuses a job that no session owns. */
    readonly owner: SessionId
    run(record: JobRecord): JobHooks
  }): string
  /** Collect a job's settlement in the name of its owner, so that no completion notice is left to deliver. */
  wait(id: string, timeoutMs: number, caller: SessionId): Promise<unknown>
}

/** How a started job reports while it runs. */
interface JobRecord {
  append(text: string): void
}

/** What a started job hands back: how to stop it, and how it ends. */
interface JobHooks {
  cancel(): void
  done: Promise<{ readonly status: 'completed' | 'killed' | 'failed'; readonly detail: string }>
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One watched project: a watcher on its root plus one on each direct subdirectory. */
interface ProjectWatch {
  readonly root: FsTarget
  readonly close: () => Promise<void>
  readonly directories: Map<string, () => Promise<void>>
  timer?: NodeJS.Timeout
}

/**
 * Announce CodeGraph indexes per step and hide the exploration tool where no index exists.
 *
 * The announcement is a durable user-role message, so a compaction that shadows
 * it makes the next step announce again. Tool visibility and the server's prompt
 * section are decided per agent from its session directory: `tools.restrict` needs the tool to be registered
 * already and takes effect from the next tool resolution, so it is applied when
 * an agent is created, whenever the tool registry changes, and — through
 * `ctx.fs.watch` — whenever a project's directories change.
 *
 * @param ctx - plugin context; every listener, mask, and watcher is released with it.
 * @param config - validated plugin configuration with defaults applied.
 */
export function apply(ctx: Context, config: Required<Config>): void {
  const probe: DirectoryProbe = ctx.fs
  const toolName = config.toolName
  const instructionsSection = serverSectionName(config.serverName)
  const lifecycle = new AbortController()

  // ---- tool visibility ----

  /** Whether each agent's project holds an index; hides the tool and its server section, and denies stale calls. */
  const indexed = new WeakMap<Agent, boolean>()
  /** Live `tools.restrict` disposers, one per masked agent. */
  const masks = new Map<Agent, () => void>()
  const syncMask = (agent: Agent, hasIndex: boolean): void => {
    indexed.set(agent, hasIndex)
    const mask = masks.get(agent)
    if (hasIndex) {
      mask?.()
      masks.delete(agent)
      return
    }
    // `restrict` throws for a name that is not a registered global tool, so wait for `tools/change` instead.
    if (mask !== undefined || ctx.tools.get(toolName) === undefined) return
    try {
      masks.set(agent, agent.ctx.tools.restrict({ deny: [toolName] }))
    } catch (error: unknown) {
      ctx.logger.warn(`dsh-codegraph: could not hide "${toolName}" for one agent: ${describe(error)}`)
    }
  }

  // A conversation that already saw the tool may still call it; the registry reports a
  // restricted tool as unknown, so give the model the actual reason instead.
  ctx.tools.guard(exec => exec.name === toolName && exec.agent !== undefined && indexed.get(exec.agent) === false
    ? HIDDEN_TOOL_REASON
    : undefined)

  // The MCP client registers the server's instructions, and the resource runtime lists
  // it among the resource servers, both as global sections; an unindexed project would
  // otherwise still read that the service is available.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const presented = await next()
    if (context.agent === undefined || indexed.get(context.agent) !== false) return presented
    const withoutInstructions = withoutSection(presented, instructionsSection)
    const sections = withoutInstructions.sections.map(section => section.name === RESOURCE_SERVERS_SECTION
      ? { ...section, text: withoutResourceServer(section.text, config.serverName) }
      : section)
    return sections.every((section, position) => section === withoutInstructions.sections[position])
      ? withoutInstructions
      : { ...withoutInstructions, sections }
  })

  // ---- scans ----

  const unscanned = new Set<string>()
  const scan = async (cwd: string, signal?: AbortSignal): Promise<IndexScan | undefined> => {
    const control = signal === undefined ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal])
    try {
      const result = await scanIndexes(probe, cwd, control)
      unscanned.delete(cwd)
      return result
    } catch (error: unknown) {
      if (control.aborted) return undefined
      if (!unscanned.has(cwd)) {
        unscanned.add(cwd)
        ctx.logger.warn(`dsh-codegraph: could not inspect ${JSON.stringify(cwd)}; its tools and context stay as they are until a later scan succeeds: ${describe(error)}`)
      }
      return undefined
    }
  }

  // ---- watchers ----

  const projects = new Map<string, ProjectWatch>()
  const pendingWatches = new Map<string, Promise<void>>()
  const unwatchable = new Set<string>()
  const warnedWatchers = new Set<string>()

  const closeQuietly = async (close: () => Promise<void>, label: string): Promise<void> => {
    try {
      await close()
    } catch (error: unknown) {
      ctx.logger.warn(`dsh-codegraph: could not close the watcher on ${JSON.stringify(label)}: ${describe(error)}`)
    }
  }

  const closeProject = async (cwd: string): Promise<void> => {
    const project = projects.get(cwd)
    if (project === undefined) return
    projects.delete(cwd)
    clearTimeout(project.timer)
    await Promise.all([project.close, ...project.directories.values()].map(close => closeQuietly(close, cwd)))
  }

  const usedBy = (cwd: string): boolean =>
    ctx.agents.list().some(agent => ctx.workingDirectory.get(agent.session) === cwd)

  const pruneProjects = (): void => {
    for (const cwd of projects.keys()) if (!usedBy(cwd)) void closeProject(cwd)
  }

  const changed = (cwd: string): void => {
    const project = projects.get(cwd)
    if (project === undefined || lifecycle.signal.aborted) return
    clearTimeout(project.timer)
    project.timer = setTimeout(() => { void reconcile(cwd) }, RESCAN_DELAY_MS)
    project.timer.unref()
  }

  const watchDirectory = async (target: FsTarget, cwd: string, label: string): Promise<(() => Promise<void>) | undefined> => {
    if (unwatchable.has(label)) return undefined
    try {
      // The host provider reports a changed directory without naming the change; re-read on every notification.
      return await ctx.fs.watch(target, error => {
        if (error !== undefined && !warnedWatchers.has(label)) {
          warnedWatchers.add(label)
          ctx.logger.warn(`dsh-codegraph: watcher on ${JSON.stringify(label)} reported an error: ${describe(error)}`)
        }
        changed(cwd)
      }, lifecycle.signal)
    } catch (error: unknown) {
      lifecycle.signal.throwIfAborted()
      unwatchable.add(label)
      ctx.logger.warn(`dsh-codegraph: cannot watch ${JSON.stringify(label)}; index changes there apply when a session takes its next step: ${describe(error)}`)
      return undefined
    }
  }

  const followSubdirectories = async (project: ProjectWatch, cwd: string): Promise<void> => {
    if (lifecycle.signal.aborted || projects.get(cwd) !== project) return
    const entries = await probe.listDir(project.root, lifecycle.signal)
    if (lifecycle.signal.aborted || projects.get(cwd) !== project) return
    const present = new Set(entries.filter(entry => entry.type !== 'file').map(entry => entry.name))
    for (const [name, close] of project.directories) {
      if (present.has(name)) continue
      project.directories.delete(name)
      void closeQuietly(close, join(cwd, name))
    }
    for (const entry of entries) {
      if (entry.type === 'file' || project.directories.has(entry.name)) continue
      const close = await watchDirectory(entry.target, cwd, join(cwd, entry.name))
      if (close === undefined) continue
      if (lifecycle.signal.aborted || projects.get(cwd) !== project) {
        await closeQuietly(close, cwd)
        return
      }
      project.directories.set(entry.name, close)
    }
  }

  const watchProject = async (cwd: string): Promise<void> => {
    if (projects.has(cwd) || unwatchable.has(cwd) || lifecycle.signal.aborted) return
    let root: FsTarget
    try {
      root = await probe.resolve(cwd, { signal: lifecycle.signal })
    } catch (error: unknown) {
      // The scan that precedes watching already reported an unreadable project directory.
      lifecycle.signal.throwIfAborted()
      void error
      return
    }
    const close = await watchDirectory(root, cwd, cwd)
    if (close === undefined) return
    if (lifecycle.signal.aborted || !usedBy(cwd)) {
      await closeQuietly(close, cwd)
      return
    }
    const project: ProjectWatch = { root, close, directories: new Map() }
    projects.set(cwd, project)
    try {
      await followSubdirectories(project, cwd)
    } catch (error: unknown) {
      if (!lifecycle.signal.aborted) {
        ctx.logger.warn(`dsh-codegraph: stopped watching ${JSON.stringify(cwd)}: ${describe(error)}`)
        await closeProject(cwd)
      }
    }
  }

  const ensureWatched = (cwd: string): void => {
    if (projects.has(cwd) || pendingWatches.has(cwd) || unwatchable.has(cwd)) return
    const pending = watchProject(cwd)
      .finally(() => { pendingWatches.delete(cwd) })
      .catch((error: unknown) => { ctx.logger.warn(`dsh-codegraph: could not watch ${JSON.stringify(cwd)}: ${describe(error)}`) })
    pendingWatches.set(cwd, pending)
  }

  const reconcile = async (cwd: string): Promise<void> => {
    const project = projects.get(cwd)
    if (project === undefined || lifecycle.signal.aborted) return
    try {
      await followSubdirectories(project, cwd)
    } catch (error: unknown) {
      if (!lifecycle.signal.aborted) {
        ctx.logger.warn(`dsh-codegraph: stopped watching ${JSON.stringify(cwd)}: ${describe(error)}`)
        await closeProject(cwd)
      }
    }
    refreshAgents()
  }

  // ---- refresh ----

  let refreshTail: Promise<void> = Promise.resolve()
  let refreshQueued = false
  const refreshAgents = (): void => {
    if (refreshQueued || lifecycle.signal.aborted) return
    refreshQueued = true
    refreshTail = refreshTail.then(async () => {
      refreshQueued = false
      const scans = new Map<string, Promise<IndexScan | undefined>>()
      for (const agent of ctx.agents.list()) {
        const cwd = ctx.workingDirectory.get(agent.session)
        let pending = scans.get(cwd)
        if (pending === undefined) scans.set(cwd, pending = scan(cwd))
        const result = await pending
        if (lifecycle.signal.aborted) return
        if (result !== undefined) syncMask(agent, result.indexes.length > 0)
        if (config.watch) ensureWatched(cwd)
      }
    }).catch((error: unknown) => {
      refreshQueued = false
      ctx.logger.warn(`dsh-codegraph: refresh failed: ${describe(error)}`)
    })
  }

  const refreshAgent = async (agent: Agent, signal?: AbortSignal): Promise<void> => {
    const cwd = ctx.workingDirectory.get(agent.session)
    const result = await scan(cwd, signal)
    if (result === undefined || lifecycle.signal.aborted) return
    syncMask(agent, result.indexes.length > 0)
    if (config.watch) ensureWatched(cwd)
  }

  // ---- index creation ----

  /**
   * Locate a CLI for a process that may not have inherited the user's shell PATH.
   *
   * A GUI-launched Harness often lacks the directories user-installed tools
   * live in, so a bare name that the inherited PATH cannot resolve is tried
   * once more against those directories; the matching PATH then reaches the
   * child process too.
   */
  const resolveCli = async (subprocess: SubprocessRuntime, command: string, signal?: AbortSignal): Promise<{ readonly executable: string; readonly env: NodeJS.ProcessEnv }> => {
    try {
      return { executable: await subprocess.resolveExecutable(command, undefined, signal), env: {} }
    } catch (error: unknown) {
      if (isAbsolute(command) || signal?.aborted === true) throw error
      const home = homedir()
      const inherited = process.env.PATH ?? ''
      const directories = [...USER_BIN_DIRECTORIES.map(directory => join(home, directory)), ...SYSTEM_BIN_DIRECTORIES]
      const path = [...directories, inherited].filter(entry => entry.length > 0).join(delimiter)
      try {
        const executable = await subprocess.resolveExecutable(command, { PATH: path }, signal)
        return { executable, env: { PATH: path } }
      } catch {
        throw error
      }
    }
  }

  /** The sentence that tells the user how to name the CLI when the configured one cannot be found. */
  const cliHint = (reason: string): string =>
    /not found on PATH|not an executable file/u.test(reason)
      ? ' Set codegraphCommand to the absolute path of the CodeGraph CLI.'
      : ''

  /** Start an already resolved program in a directory through the host subprocess seam and keep its output. */
  const startCommand = async (
    subprocess: SubprocessRuntime, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal,
  ) => {
    const control = signal === undefined ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal])
    const collect = { maxBytes: COMMAND_OUTPUT_BYTES }
    const handle = subprocess.spawn({
      argv, cwd, signal: control, graceMs: COMMAND_GRACE_MS,
      stdio: { stdin: 'ignore', stdout: collect, stderr: collect },
      env: { ...env, NO_COLOR: '1' },
    })
    const outcome = await handle.done
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: handle.collected.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected.stderr?.readFrom(0).text ?? '',
    }
  }

  /** Run one command of the init flow; `argv[0]` is resolved here, so the flow names the CLI as configured. */
  const runCommand = (subprocess: SubprocessRuntime): CommandRunner => async (argv, cwd, signal) => {
    const control = signal === undefined ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal])
    const [command, ...args] = argv
    if (command === undefined) throw new Error('dsh-codegraph: an empty command was requested')
    const { executable, env } = await resolveCli(subprocess, command, control)
    return startCommand(subprocess, [executable, ...args], cwd, env, signal)
  }

  /**
   * The init route's work: create the index where the session works, keep it
   * out of Git, and let every agent in that project resolve the tool and the
   * announcement again. The answer tells the page whether the index exists now.
   */
  const createIndex = async (agent: Agent, signal: AbortSignal): Promise<InitResponse> => {
    const subprocess = ctx.get('subprocess')
    if (subprocess === undefined) {
      return { ok: false, message: 'This Harness composition provides no subprocess service.' }
    }
    const cwd = ctx.workingDirectory.get(agent.session)
    const control = AbortSignal.any([lifecycle.signal, signal])
    try {
      const ignore = await ctx.fs.resolve(join(cwd, IGNORE_FILE), { signal: control })
      // The user asked for this write in the project itself, so it is fenced to that project
      // rather than to the model's session policy.
      const policy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: cwd }
      const outcome = await initProject({
        run: runCommand(subprocess),
        readIgnore: async () => {
          if (await ctx.fs.stat(ignore, control) === undefined) return undefined
          return ctx.fs.readText(ignore, control)
        },
        writeIgnore: async content => {
          await ctx.fs.writeText(ignore, content, undefined, control, policy)
        },
      }, { command: [config.codegraphCommand], cwd }, control)
      if (outcome.kind !== 'created') return { ok: false, message: renderInitResult(outcome, cwd) }
      refreshAgents()
      return { ok: true }
    } catch (error: unknown) {
      const reason = describe(error)
      return { ok: false, message: `${reason}${cliHint(reason)}` }
    }
  }

  // ---- background sync ----

  // CodeGraph brings an index up to date by itself only while one of its processes
  // has the project open. Edits a round leaves behind would wait until then, so
  // after the endings of a burst of rounds settle, every index under each ended
  // round's project — the directories the announcement lists for it — is synced
  // in the background, one at a time.

  const warnedSync = new Set<string>()
  const warnSync = (key: string, message: string): void => {
    if (warnedSync.has(key)) return
    warnedSync.add(key)
    ctx.logger.warn(message)
  }

  /** The host's background-job registry, when the composition provides one; a reported pass registers there to be seen. */
  const jobRegistry = (): JobRegistry | undefined => {
    const jobs: unknown = ctx.get('jobs')
    if (typeof jobs !== 'object' || jobs === null) return undefined
    const { start, wait } = jobs as Partial<JobRegistry>
    return typeof start === 'function' && typeof wait === 'function' ? jobs as JobRegistry : undefined
  }

  /**
   * Sync every index under the given projects once and tell `onResult` what became
   * of each. Without a subprocess service or the CLI nothing runs, and that comes
   * back as the failure it is. The result reaches the log and the caller.
   */
  const syncKnownIndexes = async (projects: readonly string[], signal: AbortSignal, onResult?: (line: string) => void): Promise<SyncReport | undefined> => {
    const subprocess = ctx.get('subprocess')
    if (subprocess === undefined) {
      const reason = 'this Harness composition provides no subprocess service.'
      warnSync('subprocess', `dsh-codegraph: ${reason} Indexes are not synced in the background.`)
      return { attempted: 0, updated: [], failed: [{ root: '', reason }] }
    }
    const roots = await collectSyncRoots(projects, {
      scan: (project, scan) => scanIndexes(probe, project, scan),
      timeoutMs: SYNC_SCAN_TIMEOUT_MS,
    }, signal)
    if (roots.length === 0 || signal.aborted) return undefined
    let cli: { readonly executable: string; readonly env: NodeJS.ProcessEnv }
    try {
      cli = await resolveCli(subprocess, config.codegraphCommand, signal)
    } catch (error: unknown) {
      if (signal.aborted) return undefined
      const cause = describe(error)
      const reason = `the CodeGraph CLI could not be started: ${cause}.${cliHint(cause)}`
      warnSync(`cli:${cause}`, `dsh-codegraph: could not sync indexes in the background: ${reason}`)
      return { attempted: 0, updated: [], failed: [{ root: config.codegraphCommand, reason }] }
    }
    const report = await syncIndexes(roots, {
      command: cli.executable,
      run: (argv, cwd, control) => startCommand(subprocess, argv, cwd, cli.env, control),
      timeoutMs: SYNC_TIMEOUT_MS,
      onResult,
    }, signal)
    if (report.updated.length > 0) {
      ctx.logger.info(`dsh-codegraph: synced ${report.updated.length} of ${report.attempted} index(es) in the background: `
        + report.updated.map(({ root, files }) => `${root} (${files} files)`).join(', '))
    }
    // A failure is worth a line per cause, not a line per round.
    for (const { root, reason } of report.failed) {
      warnSync(`sync:${root}:${reason}`, `dsh-codegraph: could not sync the index in ${JSON.stringify(root)}; a session catches it up when it next opens the project: ${reason}`)
    }
    return report
  }

  /** The agent in whose session the last round ended; a reported pass belongs to that session. */
  let sponsor: Agent | undefined
  /** Working directories of the sessions whose rounds ended since a pass last took them; each is synced as its own project. */
  const pendingProjects = new Set<string>()

  /**
   * The session a reported pass is shown in: where the last round ended, or
   * that subagent's parent, so that the record lands where the user looks.
   * Undefined when neither is a live agent.
   */
  const sponsorOf = (agent: Agent | undefined): Agent | undefined => {
    const live = (candidate: Agent | undefined): boolean =>
      candidate !== undefined && ctx.agents.get(candidate.id) !== undefined
    if (agent === undefined) return undefined
    if (live(agent) && agent.session.header.origin !== 'subagent') return agent
    const parent = agent.session.header.parentSession
    const guardian = parent === undefined ? undefined : ctx.agents.get(parent)
    if (live(guardian)) return guardian
    return live(agent) ? agent : undefined
  }

  /**
   * Run one pass, then show what came of it where the Host shows background
   * work. A pass that updated or failed an index leaves a job in the job list
   * of the session whose round ended, with each index's result as its output;
   * a pass that found every index current leaves no record, and so does a pass
   * that failed exactly as the last reported one did. The record wakes no agent.
   * Without a job registry, or without a live session to show it in, only the log
   * tells of it.
   */
  let reportedFailures: string | undefined
  const syncAfterRoundEnds = async (): Promise<void> => {
    // Taken now: a round that ends while this pass runs belongs to the next one.
    const projects = [...pendingProjects]
    pendingProjects.clear()
    const lines: string[] = []
    const report = await syncKnownIndexes(projects, lifecycle.signal, line => { lines.push(line) })
    if (report === undefined || lifecycle.signal.aborted || (report.updated.length === 0 && report.failed.length === 0)) return
    const jobs = jobRegistry()
    const owner = sponsorOf(sponsor)
    if (jobs === undefined || owner === undefined) return
    const failed = report.failed.length > 0
    // The same failure is news once; it is told again only when it changes or clears and returns.
    const failures = report.failed.map(({ root, reason }) => `${root}: ${reason}`).join('\n')
    if (failed && failures === reportedFailures) return
    reportedFailures = failed ? failures : undefined
    const outcome = !failed
      ? { status: 'completed' as const, detail: `${report.updated.length} of ${report.attempted} indexes updated` }
      : report.attempted === 0
        ? { status: 'failed' as const, detail: report.failed[0].reason }
        : { status: 'failed' as const, detail: `${report.failed.length} of ${report.attempted} indexes could not be synced` }
    try {
      const id = jobs.start({
        ...SYNC_JOB,
        owner: owner.id,
        // The work is done already: the record exists to be read, not followed.
        run: record => {
          for (const line of lines) record.append(`${line}\n`)
          return { cancel: () => {}, done: Promise.resolve(outcome) }
        },
      })
      // A settlement nobody collects is announced to the owning session as a notice
      // that wakes its agent; the model never started this job and holds no id for it.
      void jobs.wait(id, REPORT_SETTLE_WAIT_MS, owner.id).catch(() => {})
    } catch (error: unknown) {
      warnSync('jobs', `dsh-codegraph: the job list refused to show a background sync result (${describe(error)}).`)
    }
  }

  // ---- routes for the Web half ----

  /** JSON response; both answers are live facts of one Session, so nothing is cached. */
  const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(payload))
  }

  /** Refuse a method the route does not serve. */
  const sendMethodNotAllowed = (res: ServerResponse, allow: 'GET' | 'POST'): void => {
    res.statusCode = 405
    res.setHeader('allow', allow)
    res.end()
  }

  /** The live agent a request names; a malformed or unknown Session is answered and yields undefined. */
  const agentOf = (res: ServerResponse, sessionId: unknown): Agent | undefined => {
    if (typeof sessionId !== 'string' || sessionId === '') {
      sendJson(res, 400, { code: 'bad-request', message: 'the request must name one session' })
      return undefined
    }
    const agent = ctx.agents.get(sessionId as SessionId)
    if (agent === undefined) sendJson(res, 404, { code: 'not-found', message: `no live agent for session ${sessionId}` })
    return agent
  }

  /** Read a small JSON request body; null when it is not JSON or exceeds the ceiling. */
  const readJsonBody = async (req: IncomingMessage): Promise<unknown | null> => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.byteLength
      // Drain the remainder so the refusal is a readable response, not a socket cut.
      if (size > MAX_BODY_BYTES) {
        req.resume()
        return null
      }
      chunks.push(chunk)
    }
    try {
      return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    } catch {
      return null
    }
  }

  // The page reaches the plugin through two routes on the composition's web server, admitted by
  // the connection service exactly like its other calls (Host/Origin fence and login credential).
  // The scope opens once both services are up and closes with them; a composition without them
  // (a headless Host) has no page to ask, and the announcement and the tool mask work as before.
  ctx.inject(['webServer', 'connection'], (scope) => {
    /** Apply the fence every route starts with; true when the request was answered with a refusal. */
    const rejected = (req: IncomingMessage, res: ServerResponse): boolean => {
      const rejection = scope.connection.requestRejection(req)
      if (rejection === undefined) return false
      res.statusCode = rejection
      res.end()
      return true
    }
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: STATUS_PATH,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        const agent = agentOf(res, new URL(String(req.url), 'http://localhost').searchParams.get('sessionId'))
        if (agent === undefined) return
        // An agent whose first scan failed is judged again rather than reported as unindexed.
        if (indexed.get(agent) === undefined) await refreshAgent(agent)
        const response: StatusResponse = { indexed: indexed.get(agent) === true }
        sendJson(res, 200, response)
      },
    }), `dsh-codegraph: GET ${STATUS_PATH}`)
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: INIT_PATH,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        let body: unknown | null
        try {
          body = await readJsonBody(req)
        } catch {
          // Swallows connection errors mid-body: there is nobody left to answer precisely.
          return
        }
        if (body === null) {
          sendJson(res, 400, { code: 'bad-request', message: 'the body must be a small JSON object naming "sessionId"' })
          return
        }
        const agent = agentOf(res, typeof body === 'object' && body !== null ? (body as { sessionId?: unknown }).sessionId : undefined)
        if (agent === undefined) return
        // A page that goes away while the CLI runs cancels the creation.
        const cancel = new AbortController()
        res.on('close', () => { if (!res.writableEnded) cancel.abort() })
        sendJson(res, 200, await createIndex(agent, cancel.signal))
      },
    }), `dsh-codegraph: POST ${INIT_PATH}`)
  })

  // ---- wiring ----

  // Agent creation is awaited by the host, so the first step of every agent
  // resolves its tools against the right visibility.
  ctx.on('agent/created', async ({ agent, signal }) => {
    await refreshAgent(agent, signal)
    return undefined
  }, { global: true })

  // The tool may register after its agents exist (an MCP server connecting), or re-register.
  ctx.on('tools/change', refreshAgents, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    masks.get(agent)?.()
    masks.delete(agent)
    pruneProjects()
  }, { global: true })

  // DSH 0.2.2 records a host move of the session directory as `working-directory/change`.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'working-directory/change') return
    const agent = ctx.agents.list().find(candidate => candidate.session === session)
    if (agent !== undefined) void refreshAgent(agent)
    pruneProjects()
  })

  // A round that ends, a subagent's included, may have left edits in the indexes of
  // its own project; the endings of one multi-agent run settle into a single pass,
  // shown in the session whose round ended last.
  if (config.syncAfterRound) {
    const syncAfterRound = createSettledRunner(syncAfterRoundEnds, { delayMs: SYNC_SETTLE_MS, signal: lifecycle.signal })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      sponsor = agent
      pendingProjects.add(ctx.workingDirectory.get(agent.session))
      syncAfterRound.request()
    }, { global: true })
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    // Downstream listeners (compaction among them) may replace the surface; judge visibility after them.
    const decision = await next()
    // A rejected or message-less step must not become a request for context alone.
    if (decision.kind === 'reject' || decision.messages.length === 0 || signal.aborted) return decision
    const result = await scan(ctx.workingDirectory.get(agent.session), signal)
    signal.throwIfAborted()
    if (result === undefined) return decision
    syncMask(agent, result.indexes.length > 0)
    const plan = planInjection(result, visibleContextText(agent.session.deriveMessages()))
    if (plan === undefined) return decision
    const context: UserMessage = createUserMessage({
      content: [{ type: 'text', text: plan.text }],
      source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text: plan.text }] },
    })
    return { ...decision, messages: [...decision.messages, context] }
  })

  ctx.effect(() => () => {
    lifecycle.abort(new Error('dsh-codegraph disposed'))
    for (const dispose of masks.values()) dispose()
    masks.clear()
    for (const cwd of [...projects.keys()]) void closeProject(cwd)
  }, 'dsh-codegraph: release tool masks and directory watchers')

  // Agents may already exist when the plugin is enabled at runtime.
  refreshAgents()
}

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
 * @module dsh-codegraph
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import Schema from '@deepseek-ai/schemastery'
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
}

export const Config = Schema.object({
  toolName: Schema.string().default('mcp__codegraph__codegraph_explore')
    .description('Registered name of the CodeGraph exploration tool that unindexed projects lose'),
  serverName: Schema.string().default('codegraph')
    .description('MCP server alias whose "### MCP server" instructions unindexed projects lose as well'),
  watch: Schema.boolean().default(true)
    .description('Watch project directories so index changes reach open sessions'),
})

/** Reason a stale call of the hidden tool receives. */
const HIDDEN_TOOL_REASON = 'CodeGraph exploration is unavailable: this project has no .codegraph index.'
/** Burst coalescing before a watcher notification re-reads a project. */
const RESCAN_DELAY_MS = 100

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

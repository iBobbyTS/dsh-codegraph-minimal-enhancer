/**
 * CodeGraph index discovery, rendering, and injection planning.
 *
 * Host-free at runtime: the filesystem is reached through the small
 * {@link DirectoryProbe} surface that the host `ctx.fs` provider satisfies,
 * so this logic is testable against an in-memory tree. The one exception is
 * the kernel name read from `/proc/version` to recognise WSL.
 *
 * @module dsh-codegraph/codegraph-indexes
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { FsDirEntry, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'

/** Directory operations the scan needs; satisfied by the host `ctx.fs` provider. */
export interface DirectoryProbe {
  /** Resolve a path into the provider's stable target identity. */
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget>
  /** Return target metadata, or undefined when the target is absent. */
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  /** List the direct children of a directory in stable name order. */
  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
}

/** Name of the directory a CodeGraph index lives in, unless `CODEGRAPH_DIR` or a WSL Windows drive picks another. */
export const INDEX_DIRECTORY = '.codegraph'
/** Directory a fresh project on a Windows drive under WSL gets, so it never shares an index with Windows CodeGraph. */
export const WSL_INDEX_DIRECTORY = '.codegraph-wsl'
/** File that holds the index; a data directory without it is not an index. */
export const INDEX_DATABASE = 'codegraph.db'

/** Facts of the Host that decide where CodeGraph keeps an index under a project. */
export interface IndexEnvironment {
  /** The variables the CodeGraph CLI reads; `CODEGRAPH_DIR` renames the data directory. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Whether the Host runs inside WSL, where a project on a Windows drive keeps its index apart from Windows. */
  readonly wsl: boolean
}

/**
 * Whether a process runs inside WSL, by the signals CodeGraph uses: the WSL
 * variables first, then the kernel name in `/proc/version`.
 *
 * @param env - the process variables.
 * @param platform - `process.platform`.
 * @param procVersion - text of `/proc/version`, or undefined where it does not exist.
 */
export function isWsl(env: IndexEnvironment['env'], platform: string, procVersion: string | undefined): boolean {
  if (platform !== 'linux') return false
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true
  const version = procVersion?.toLowerCase() ?? ''
  return version.includes('microsoft') || version.includes('wsl')
}

/**
 * Whether CodeGraph honors a `CODEGRAPH_DIR` value: a plain directory name,
 * so the index stays in the project. One with a separator, a traversal, or an
 * absolute path is ignored in favor of the default.
 */
export function isDataDirName(name: string): boolean {
  return name !== '.' && !name.includes('..') && !name.includes('/') && !name.includes('\\') && !isAbsolute(name)
}

let hostWsl: boolean | undefined

/** The environment CodeGraph runs under from this Host: its variables, and whether it is inside WSL. */
export function hostEnvironment(): IndexEnvironment {
  hostWsl ??= isWsl(process.env, process.platform, procVersion())
  return { env: process.env, wsl: hostWsl }
}

function procVersion(): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    return readFileSync('/proc/version', 'utf8')
  } catch {
    return undefined
  }
}

/** True for a WSL Windows-drive mount such as `/mnt/c` or `/mnt/d/project`, and nothing else. */
function isWindowsDriveMount(project: string): boolean {
  return /^\/mnt\/[a-z](\/|$)/i.test(project.replaceAll('\\', '/'))
}

/**
 * Name of the system-prompt section the host registers for one MCP server's
 * instructions (`### MCP server: <server>`).
 */
export function serverSectionName(server: string): string {
  return `mcp:${server}`
}

/**
 * Name of the host section that lists every MCP resource server
 * (`dsh-mcp-resources`, `## MCP resource servers`).
 */
export const RESOURCE_SERVERS_SECTION = 'mcp-resource-servers'

/** Plugin name and the `MessageSourceMap` kind of the context this plugin injects. */
export const SOURCE_KIND = 'codegraph-indexes'

/** Index roots found under one project directory, in announcement order. */
export interface IndexScan {
  /** `./` when the project root is indexed, then each indexed direct subdirectory as `name/`, sorted by name. */
  readonly indexes: readonly string[]
}

/** Model-facing announcement of the current index roots. */
export function renderIndexes(indexes: readonly string[]): string {
  return `CodeGraph indexes: ${indexes.join(', ')}`
}

/** Superseding announcement for a project whose indexes all disappeared after being announced. */
export const NO_INDEXES_TEXT = 'CodeGraph indexes: none. This project holds no CodeGraph index (no codegraph.db in its data directory), '
  + 'so the codegraph_explore tool is unavailable.'

/** A conversation message reduced to the fields the context lookup reads. */
export interface VisibleMessage {
  readonly role: string
  readonly source: { readonly kind: string }
  readonly content: readonly { readonly type: string; readonly text?: string }[]
}

/**
 * Text of the latest model-visible announcement from this plugin.
 *
 * The derived history already excludes nodes a compaction shadowed, so an
 * announcement that was compacted away is no longer found here.
 *
 * @param messages - the session's derived model-visible history, in order.
 * @returns the announcement text, or undefined when none is visible.
 */
export function visibleContextText(messages: readonly VisibleMessage[]): string | undefined {
  for (const message of messages.toReversed()) {
    if (message.role !== 'user' || message.source.kind !== SOURCE_KIND) continue
    return message.content
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('\n')
  }
  return undefined
}

/** Whether an announcement should enter the current step, and with which text. */
export type InjectionPlan = { readonly text: string } | undefined

/**
 * Decide the context for one step from a fresh scan and the last visible announcement.
 *
 * An indexed project is announced whenever its roots differ from what the model
 * last saw. An unindexed project is announced only to retract an earlier
 * announcement; a session that never had indexes receives no context at all.
 *
 * @param scan - the fresh scan of the session's project directory.
 * @param lastVisible - the last announcement still visible to the model, if any.
 * @returns the text to inject, or undefined when the model already sees the current state.
 */
export function planInjection(scan: IndexScan, lastVisible: string | undefined): InjectionPlan {
  const text = scan.indexes.length > 0 ? renderIndexes(scan.indexes) : NO_INDEXES_TEXT
  if (scan.indexes.length === 0 && lastVisible === undefined) return undefined
  return lastVisible === text ? undefined : { text }
}

/**
 * Remove one named section from an assembled presentation.
 *
 * @param presentation - the assembly handed to the `system-prompt/assemble` waterfall.
 * @param name - the section to drop.
 * @returns a presentation without that section, or the same object when it was absent.
 */
export function withoutSection(presentation: PromptPresentation, name: string): PromptPresentation {
  if (!presentation.sections.some(section => section.name === name)) return presentation
  return { ...presentation, sections: presentation.sections.filter(section => section.name !== name) }
}

/**
 * Remove one server from the host's "MCP resource servers" listing.
 *
 * That text is host-owned: a fixed sentence ending in a JSON array of sorted
 * server names. Text of any other shape is returned unchanged, so a changed
 * host template loses the hiding without ever corrupting the prompt.
 *
 * @param text - the section text as the host rendered it.
 * @param server - the server name to drop.
 * @returns the listing without that server, an empty string when it was the only
 *   one, or the input when the listing does not name it or cannot be read.
 */
export function withoutResourceServer(text: string, server: string): string {
  const match = /^(.*server argument: )(\[[^\n]*\])\.$/s.exec(text)
  if (match === null) return text
  let names: unknown
  try {
    names = JSON.parse(match[2])
  } catch {
    return text
  }
  if (!Array.isArray(names) || !names.every(name => typeof name === 'string')) return text
  const kept = names.filter(name => name !== server)
  if (kept.length === names.length) return text
  return kept.length === 0 ? '' : `${match[1]}${JSON.stringify(kept)}.`
}

/** Metadata of a path, or undefined when it is absent or cannot be reached; cancellation still propagates. */
async function statOf(probe: DirectoryProbe, path: string, signal?: AbortSignal): Promise<FsInfo | undefined> {
  try {
    const target = await probe.resolve(path, { signal })
    return await probe.stat(target, signal)
  } catch (error: unknown) {
    // An unreadable or vanished path holds no index; cancellation still propagates.
    signal?.throwIfAborted()
    void error
    return undefined
  }
}

const isDirectory = async (probe: DirectoryProbe, path: string, signal?: AbortSignal): Promise<boolean> =>
  (await statOf(probe, path, signal))?.type === 'directory'

const exists = async (probe: DirectoryProbe, path: string, signal?: AbortSignal): Promise<boolean> =>
  (await statOf(probe, path, signal)) !== undefined

/**
 * Name of the data directory CodeGraph uses under one project, decided the way
 * its own `getCodeGraphDir` does. A valid `CODEGRAPH_DIR` wins. Otherwise a
 * project on a Windows drive under WSL keeps its index apart from Windows
 * CodeGraph: its WSL directory when it has one, the default when an index was
 * built before the two were split, and otherwise a fresh WSL directory.
 * Everywhere else it is the plain default.
 */
async function dataDirectory(probe: DirectoryProbe, project: string, environment: IndexEnvironment, signal?: AbortSignal): Promise<string> {
  const override = environment.env.CODEGRAPH_DIR?.trim()
  if (override) return isDataDirName(override) ? override : INDEX_DIRECTORY
  if (!environment.wsl || !isWindowsDriveMount(project)) return INDEX_DIRECTORY
  if (await isDirectory(probe, join(project, WSL_INDEX_DIRECTORY), signal)) return WSL_INDEX_DIRECTORY
  if (await exists(probe, join(project, INDEX_DIRECTORY, INDEX_DATABASE), signal)) return INDEX_DIRECTORY
  return WSL_INDEX_DIRECTORY
}

/**
 * Whether a project holds an index, by the two facts CodeGraph requires before
 * it looks inside the database: the data directory is a directory, and it holds
 * `codegraph.db`. A directory without the database (a checkout that only
 * carried the directory's own `.gitignore`, an interrupted `init`) is not an
 * index. Whether the database carries the schema is left to CodeGraph.
 */
async function hasIndex(probe: DirectoryProbe, project: string, environment: IndexEnvironment, signal?: AbortSignal): Promise<boolean> {
  const directory = await dataDirectory(probe, project, environment, signal)
  if (!(await isDirectory(probe, join(project, directory), signal))) return false
  return exists(probe, join(project, directory, INDEX_DATABASE), signal)
}

/**
 * Find every CodeGraph index under one project directory: the root itself and
 * each direct subdirectory. Deeper nesting is not discovered.
 *
 * A project counts as indexed by the two facts CodeGraph requires before it
 * looks inside the database; see {@link hasIndex}.
 *
 * @param probe - host filesystem provider.
 * @param cwd - absolute project directory.
 * @param signal - cancels the scan.
 * @param environment - where the Host runs; defaults to this process.
 * @returns the indexed roots in announcement order.
 * @throws when the project directory itself cannot be listed, so callers can
 *   tell "no index" apart from "unknown".
 */
export async function scanIndexes(
  probe: DirectoryProbe, cwd: string, signal?: AbortSignal, environment: IndexEnvironment = hostEnvironment(),
): Promise<IndexScan> {
  signal?.throwIfAborted()
  const root = await probe.resolve(cwd, { signal })
  const [rootIndexed, entries] = await Promise.all([
    hasIndex(probe, cwd, environment, signal),
    probe.listDir(root, signal),
  ])
  signal?.throwIfAborted()
  // Files cannot hold an index. Every other direct child is probed so that a
  // symlinked directory is followed by `resolve` rather than filtered by its listing type.
  const names = entries.filter(entry => entry.type !== 'file').map(entry => entry.name).sort()
  const indexed = await Promise.all(names.map(name => hasIndex(probe, join(cwd, name), environment, signal)))
  signal?.throwIfAborted()
  const indexes: string[] = []
  if (rootIndexed) indexes.push('./')
  names.forEach((name, position) => {
    if (indexed[position]) indexes.push(`${name}/`)
  })
  return { indexes }
}

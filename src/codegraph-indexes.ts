/**
 * CodeGraph index discovery, rendering, and injection planning.
 *
 * Host-free at runtime: the filesystem is reached through the small
 * {@link DirectoryProbe} surface that the host `ctx.fs` provider satisfies,
 * so this logic is testable against an in-memory tree.
 *
 * @module dsh-codegraph/codegraph-indexes
 */

import { join } from 'node:path'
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

/** Name of the directory a CodeGraph index lives in. */
export const INDEX_DIRECTORY = '.codegraph'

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
export const NO_INDEXES_TEXT = 'CodeGraph indexes: none. No .codegraph directory was found in this project, '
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

async function isDirectory(probe: DirectoryProbe, path: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const target = await probe.resolve(path, { signal })
    return (await probe.stat(target, signal))?.type === 'directory'
  } catch (error: unknown) {
    // An unreadable or vanished path holds no index; cancellation still propagates.
    signal?.throwIfAborted()
    void error
    return false
  }
}

/**
 * Find every CodeGraph index under one project directory: the root itself and
 * each direct subdirectory. Deeper nesting is not discovered.
 *
 * @param probe - host filesystem provider.
 * @param cwd - absolute project directory.
 * @param signal - cancels the scan.
 * @returns the indexed roots in announcement order.
 * @throws when the project directory itself cannot be listed, so callers can
 *   tell "no index" apart from "unknown".
 */
export async function scanIndexes(probe: DirectoryProbe, cwd: string, signal?: AbortSignal): Promise<IndexScan> {
  signal?.throwIfAborted()
  const root = await probe.resolve(cwd, { signal })
  const [rootIndexed, entries] = await Promise.all([
    isDirectory(probe, join(cwd, INDEX_DIRECTORY), signal),
    probe.listDir(root, signal),
  ])
  signal?.throwIfAborted()
  // Files cannot hold an index. Every other direct child is probed so that a
  // symlinked directory is followed by `resolve` rather than filtered by its listing type.
  const names = entries.filter(entry => entry.type !== 'file').map(entry => entry.name).sort()
  const indexed = await Promise.all(names.map(name => isDirectory(probe, join(cwd, name, INDEX_DIRECTORY), signal)))
  signal?.throwIfAborted()
  const indexes: string[] = []
  if (rootIndexed) indexes.push('./')
  names.forEach((name, position) => {
    if (indexed[position]) indexes.push(`${name}/`)
  })
  return { indexes }
}

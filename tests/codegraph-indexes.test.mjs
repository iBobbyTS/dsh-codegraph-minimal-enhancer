import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  INDEX_DIRECTORY,
  NO_INDEXES_TEXT,
  planInjection,
  renderIndexes,
  RESOURCE_SERVERS_SECTION,
  scanIndexes,
  serverSectionName,
  SOURCE_KIND,
  visibleContextText,
  withoutResourceServer,
  withoutSection,
} from '../src/codegraph-indexes.ts'
import * as plugin from '../src/index.ts'

/**
 * In-memory directory tree shaped like the host `ctx.fs` provider: absolute
 * directory paths, `{ file }` records for regular files, and `listDir` that
 * deliberately answers in reverse order so the scan's own sorting is observed.
 */
function tree(paths) {
  const directories = new Set()
  const files = new Set()
  for (const path of paths) {
    if (typeof path === 'string') directories.add(path)
    else files.add(path.file)
  }
  for (const path of [...directories]) {
    for (let current = path; current !== '/' && current; current = current.slice(0, current.lastIndexOf('/'))) {
      directories.add(current)
    }
  }
  const target = path => ({ targetKey: path.replace(/\/+$/, '') || '/', displayPath: path })
  const failure = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code })
  const resolve = async (path, { signal } = {}) => {
    signal?.throwIfAborted()
    const parts = path.replace(/\/+$/, '').split('/').filter(Boolean)
    let current = ''
    for (const [position, part] of parts.entries()) {
      current += `/${part}`
      if (position < parts.length - 1 && files.has(current)) throw failure('ENOTDIR', path)
    }
    return target(path)
  }
  const stat = async (probe, signal) => {
    signal?.throwIfAborted()
    const key = probe.targetKey
    if (directories.has(key)) return { type: 'directory', version: 'v1' }
    if (files.has(key)) return { type: 'file', version: 'v1' }
    return undefined
  }
  const listDir = async (probe, signal) => {
    signal?.throwIfAborted()
    const key = probe.targetKey
    if (!directories.has(key)) throw failure('ENOENT', key)
    const prefix = `${key === '/' ? '' : key}/`
    return [...directories, ...files]
      .filter(path => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
      .map(path => ({ name: path.slice(prefix.length), type: files.has(path) ? 'file' : 'directory', target: target(path) }))
      .reverse()
  }
  return { directories, files, resolve, stat, listDir }
}

const message = (role, kind, ...content) => ({ role, source: { kind }, content })

test('exposes the plugin contract with documented defaults', () => {
  assert.equal(plugin.name, 'dsh-codegraph')
  assert.deepEqual(plugin.inject, ['agents', 'tools', 'fs', 'workingDirectory', 'systemPrompt'])
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(plugin.Config({}), {
    toolName: 'mcp__codegraph__codegraph_explore', serverName: 'codegraph', watch: true, codegraphCommand: 'codegraph',
    syncAfterRound: true,
  })
  assert.deepEqual(plugin.Config({ toolName: 'custom__explore', serverName: 'graph', watch: false, syncAfterRound: false }), {
    toolName: 'custom__explore', serverName: 'graph', watch: false, codegraphCommand: 'codegraph', syncAfterRound: false,
  })
})

test('names the host sections that carry one MCP server instructions and the resource-server listing', () => {
  assert.equal(serverSectionName('codegraph'), 'mcp:codegraph')
  assert.equal(RESOURCE_SERVERS_SECTION, 'mcp-resource-servers')
})

test('drops the server from the host resource-server listing and keeps the host format', () => {
  const sentence = '## MCP resource servers\n\nUse list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: '
  const listed = `${sentence}["chrome_devtools","codegraph","external_subagent","rea"].`
  assert.equal(withoutResourceServer(listed, 'codegraph'), `${sentence}["chrome_devtools","external_subagent","rea"].`)
  assert.equal(withoutResourceServer(listed, 'other'), listed, 'an unlisted server leaves the listing untouched')
  assert.equal(withoutResourceServer(`${sentence}["codegraph"].`, 'codegraph'), '', 'the only server removes the listing, as the host renders no servers')
})

test('leaves listing text of any other shape unchanged', () => {
  for (const text of ['', 'server argument: ["codegraph"]', 'server argument: ["codegraph",].', 'Tools may name servers: ["codegraph"].', '## MCP resource servers']) {
    assert.equal(withoutResourceServer(text, 'codegraph'), text)
  }
})

test('drops only the named section from an assembled presentation', () => {
  const presentation = {
    sections: [{ name: 'harness', text: 'identity' }, { name: 'mcp:codegraph', text: '### MCP server: codegraph' }, { name: 'tools', text: 'tools' }],
    contexts: [{ name: 'working-directory:current', text: 'cwd' }],
    variables: { provider: 'p' },
  }
  const filtered = withoutSection(presentation, 'mcp:codegraph')
  assert.deepEqual(filtered.sections.map(section => section.name), ['harness', 'tools'])
  assert.deepEqual(filtered.contexts, presentation.contexts, 'contexts stay untouched')
  assert.deepEqual(filtered.variables, { provider: 'p' }, 'variables stay untouched')
  assert.equal(presentation.sections.length, 3, 'the incoming assembly is not mutated')
  assert.equal(withoutSection(presentation, 'mcp:other'), presentation, 'an absent section returns the same object')
})

test('announces an indexed root alone as ./', async () => {
  const scan = await scanIndexes(tree([`/p/${INDEX_DIRECTORY}`, '/p/src', '/p/docs']), '/p')
  assert.deepEqual(scan.indexes, ['./'])
  assert.equal(renderIndexes(scan.indexes), 'CodeGraph indexes: ./')
})

test('announces the root and sorted subdirectories in the documented format', async () => {
  const scan = await scanIndexes(tree([
    `/p/${INDEX_DIRECTORY}`, `/p/frontend/${INDEX_DIRECTORY}`, `/p/backend/${INDEX_DIRECTORY}`, '/p/mobile',
  ]), '/p')
  assert.deepEqual(scan.indexes, ['./', 'backend/', 'frontend/'])
  assert.equal(renderIndexes(scan.indexes), 'CodeGraph indexes: ./, backend/, frontend/')
})

test('announces subdirectories alone when the root is not indexed', async () => {
  const scan = await scanIndexes(tree([`/p/backend/${INDEX_DIRECTORY}`, `/p/frontend/${INDEX_DIRECTORY}`]), '/p')
  assert.equal(renderIndexes(scan.indexes), 'CodeGraph indexes: backend/, frontend/')
})

test('finds no index in an unindexed project and ignores files and deeper nesting', async () => {
  const scan = await scanIndexes(tree([
    '/p/packages/web/' + INDEX_DIRECTORY, { file: `/p/${INDEX_DIRECTORY}` }, { file: '/p/README.md' }, '/p/src/index.ts',
  ]), '/p')
  assert.deepEqual(scan.indexes, [])
})

test('sorts subdirectories by name whatever order the provider lists', async () => {
  const scan = await scanIndexes(tree(['zeta/' + INDEX_DIRECTORY, 'Alpha/' + INDEX_DIRECTORY, 'beta/' + INDEX_DIRECTORY].map(path => `/p/${path}`)), '/p')
  assert.deepEqual(scan.indexes, ['Alpha/', 'beta/', 'zeta/'])
})

test('rejects when the project directory itself cannot be listed', async () => {
  await assert.rejects(scanIndexes(tree(['/p']), '/missing'), /ENOENT/)
})

test('honors cancellation', async () => {
  const probe = tree([`/p/${INDEX_DIRECTORY}`, `/p/a/${INDEX_DIRECTORY}`])
  const control = new AbortController()
  control.abort(new Error('scan cancelled'))
  await assert.rejects(scanIndexes(probe, '/p', control.signal), /scan cancelled/)
})

test('plans one announcement per visible state and retracts a vanished index set', () => {
  const indexed = { indexes: ['./', 'backend/'] }
  const text = 'CodeGraph indexes: ./, backend/'
  assert.deepEqual(planInjection(indexed, undefined), { text }, 'a new or compacted context receives the announcement')
  assert.equal(planInjection(indexed, text), undefined, 'an unchanged visible announcement is not repeated')
  assert.deepEqual(planInjection({ indexes: ['./'] }, text), { text: 'CodeGraph indexes: ./' }, 'a changed set supersedes the old one')
  const empty = { indexes: [] }
  assert.equal(planInjection(empty, undefined), undefined, 'a session that never had indexes stays free of context')
  assert.deepEqual(planInjection(empty, text), { text: NO_INDEXES_TEXT }, 'a vanished set retracts the earlier announcement')
  assert.equal(planInjection(empty, NO_INDEXES_TEXT), undefined, 'the retraction itself is not repeated')
})

test('reads the latest visible announcement only from this plugin\'s user messages', () => {
  const history = [
    message('user', 'user', { type: 'text', text: 'list the indexes' }),
    message('user', SOURCE_KIND, { type: 'text', text: 'CodeGraph indexes: ./' }),
    message('assistant', 'model', { type: 'text', text: 'done' }),
    message('user', 'agent-instructions', { type: 'text', text: 'AGENTS.md' }),
    message('user', SOURCE_KIND, { type: 'image', data: '...' }, { type: 'text', text: 'CodeGraph indexes: backend/' }),
    message('developer', 'tool-registry', { type: 'text', text: 'removed codegraph_explore' }),
  ]
  assert.equal(visibleContextText(history), 'CodeGraph indexes: backend/')
  assert.equal(
    visibleContextText(history.filter(entry => entry.source.kind !== SOURCE_KIND)),
    undefined,
    'announcements a compaction shadowed are no longer visible',
  )
})

test('joins multi-block announcements and tolerates blocks without text', () => {
  const history = [message('user', SOURCE_KIND, { type: 'text', text: 'CodeGraph indexes: ' }, { type: 'text', text: 'backend/' })]
  assert.equal(visibleContextText(history), 'CodeGraph indexes: \nbackend/')
})

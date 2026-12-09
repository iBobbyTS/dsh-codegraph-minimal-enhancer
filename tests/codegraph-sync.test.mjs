import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectSyncRoots, createSettledRunner, indexRoots, syncedFiles, syncIndexes } from '../src/codegraph-sync.ts'

const ok = (stdout = '') => ({ exitCode: 0, signal: null, stdout, stderr: '' })
const UPDATED = '\u25c6  Synced 3 changed files\n\u25c7  Done\n'
const CURRENT = '\u25c7  Already up to date\n\u25c7  Done\n'
const wait = (ms = 30) => new Promise(resolve => { setTimeout(resolve, ms) })

/** A pending promise that gives up when its signal aborts, like a command the Host terminates. */
const untilAborted = signal => new Promise((_, reject) => {
  signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
})

test('names the directory of every index a scan found under a project', () => {
  assert.deepEqual(indexRoots('/p', { indexes: ['./', 'api/', 'web/'] }), ['/p', '/p/api', '/p/web'])
  assert.deepEqual(indexRoots('/p', { indexes: [] }), [])
})

test('collects each indexed directory once and leaves out projects that cannot be listed', async () => {
  const asked = []
  const scan = async (project, signal) => {
    asked.push(project)
    if (project === '/gone') throw new Error('ENOENT')
    if (project === '/hung') return untilAborted(signal)
    if (project === '/plain') return undefined
    return { indexes: project.startsWith('/mono') ? ['api/', './'] : ['./'] }
  }
  const projects = ['/app', '/mono/', '/app', '/gone', '/hung', '/plain']
  const roots = await collectSyncRoots(projects, { scan, timeoutMs: 60 })
  assert.deepEqual(roots, ['/app', '/mono', '/mono/api'])
  assert.deepEqual(asked.slice().sort(), [...new Set(projects)].sort(), 'each project directory is asked once')
})

test('collects nothing once the whole lookup is cancelled', async () => {
  const cancel = new AbortController()
  const roots = await collectSyncRoots(['/app', '/mono'], {
    scan: async project => {
      cancel.abort()
      return { indexes: ['./', 'api/'] }
    },
    timeoutMs: 60,
  }, cancel.signal)
  assert.deepEqual(roots, [])
})

test('reads how many files a finished sync changed', () => {
  assert.equal(syncedFiles(UPDATED), 3)
  assert.equal(syncedFiles('\u25c6  Synced 1,234 changed files\n'), 1234)
  assert.equal(syncedFiles(CURRENT), 0)
  assert.equal(syncedFiles('a shape this plugin has not seen'), undefined)
})

test('syncs each index in turn and reports what became of it', async () => {
  const calls = []
  let active = 0
  let peak = 0
  const run = async (argv, cwd, signal) => {
    active++
    peak = Math.max(peak, active)
    calls.push([argv.join(' '), cwd])
    await wait(5)
    active--
    if (cwd === '/b') return ok(CURRENT)
    if (cwd === '/c') {
      return { exitCode: 1, signal: null, stdout: '', stderr: '\u2716 Failed to sync: CodeGraph database is locked by another process (PID 7). If this is stale, run codegraph unlock\n' }
    }
    if (cwd === '/d') throw new Error('spawn ENOENT')
    if (cwd === '/e') {
      active++
      try { return await untilAborted(signal) } catch { return { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' } } finally { active-- }
    }
    return ok(UPDATED)
  }
  const results = []
  const report = await syncIndexes(['/a', '/b', '/c', '/d', '/e', '/f'], {
    command: '/bin/codegraph', run, timeoutMs: 300, onResult: line => { results.push(line) },
  })
  assert.equal(peak, 1, 'one sync at a time')
  assert.deepEqual(calls, ['/a', '/b', '/c', '/d', '/e', '/f'].map(root => [`/bin/codegraph sync ${root}`, root]))
  assert.deepEqual(report, {
    attempted: 6,
    updated: [{ root: '/a', files: 3 }, { root: '/f', files: 3 }],
    failed: [
      { root: '/c', reason: 'exit code 1: \u2716 Failed to sync: CodeGraph database is locked by another process (PID 7). If this is stale, run codegraph unlock' },
      { root: '/d', reason: 'spawn ENOENT' },
      { root: '/e', reason: 'no result within 300 ms' },
    ],
  })
  assert.deepEqual(results, [
    '/a: 3 files synced',
    '/c: exit code 1: \u2716 Failed to sync: CodeGraph database is locked by another process (PID 7). If this is stale, run codegraph unlock',
    '/d: spawn ENOENT',
    '/e: no result within 300 ms',
    '/f: 3 files synced',
  ], 'each index reports as soon as it is known; one that was already current says nothing')
})

test('a pass that is cancelled reports nothing about the command it was waiting for', async () => {
  const cancel = new AbortController()
  const run = async (_argv, _cwd, signal) => {
    setTimeout(() => { cancel.abort(new Error('disposed')) }, 5)
    // The Host terminates the command and reports that; the outcome arrives after the abort.
    try { await untilAborted(signal) } catch { /* terminated */ }
    return { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' }
  }
  const reached = []
  const report = await syncIndexes(['/a', '/b'], { command: 'codegraph', run: async (...args) => { reached.push(args[1]); return run(...args) }, timeoutMs: 5000 }, cancel.signal)
  assert.deepEqual(reached, ['/a'], 'the pass stops with its cancelled command')
  assert.deepEqual(report, { attempted: 0, updated: [], failed: [] })
})

test('runs once after a burst settles and once more for requests that arrive during a run', async () => {
  let runs = 0
  let release
  const run = () => {
    runs++
    return runs === 2 ? new Promise(resolve => { release = resolve }) : Promise.resolve()
  }
  const runner = createSettledRunner(run, { delayMs: 5 })
  runner.request()
  runner.request()
  runner.request()
  assert.equal(runs, 0, 'nothing runs inside the settle window')
  await wait()
  assert.equal(runs, 1, 'three requests make one run')
  runner.request()
  await wait()
  assert.equal(runs, 2)
  runner.request()
  runner.request()
  await wait()
  assert.equal(runs, 2, 'a request during a run does not start a parallel run')
  release()
  await wait()
  assert.equal(runs, 3, 'and makes exactly one more run')
  await wait()
  assert.equal(runs, 3)
})

test('a runner whose lifetime ended schedules nothing', async () => {
  const lifetime = new AbortController()
  let runs = 0
  const runner = createSettledRunner(async () => { runs++ }, { delayMs: 5, signal: lifetime.signal })
  runner.request()
  lifetime.abort()
  runner.request()
  await wait()
  assert.equal(runs, 0)
})

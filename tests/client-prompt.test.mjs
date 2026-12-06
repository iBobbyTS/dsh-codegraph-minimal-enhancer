import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHttpRemote, createPromptSource, MUTE_KEY } from '../src/client-prompt.ts'

const SESSION = 'session-1'
const BLANK = true
const STARTED = false
const UNINDEXED = { ok: true, value: { indexed: false } }
const CREATED = { ok: true, value: { ok: true } }

/** Storage shaped like Web Storage with the same string semantics. */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)) },
  }
}

/** Routes answering each method from a function and counting the calls. */
function remote({ status = () => UNINDEXED, init = () => CREATED } = {}) {
  const calls = { status: [], init: [] }
  return {
    calls,
    status: async (...args) => { calls.status.push(args); return status(...args) },
    init: async (...args) => { calls.init.push(args); return init(...args) },
  }
}

async function settle() {
  for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setTimeout(resolve, 0))
}

test('the HTTP adapter sends the session to both routes and folds bad answers into the error branch', async () => {
  const calls = []
  const fetcher = async (input, init) => { calls.push([input, init]); return new Response(JSON.stringify({ indexed: true }), { status: 200 }) }
  const adapter = createHttpRemote(fetcher)
  assert.deepEqual(await adapter.status(SESSION), { ok: true, value: { indexed: true } })
  assert.equal(calls[0][0], 'dsh-codegraph/status?sessionId=session-1', 'the status route is a same-origin GET naming the session')
  await adapter.init(SESSION)
  assert.equal(calls[1][0], 'dsh-codegraph/init')
  assert.equal(calls[1][1].method, 'POST')
  assert.deepEqual(JSON.parse(calls[1][1].body), { sessionId: SESSION })

  const refused = createHttpRemote(async () => new Response('owner access required', { status: 403 }))
  assert.deepEqual(await refused.status(SESSION), { ok: false, error: { code: 'http/403', message: 'owner access required' } })

  const malformed = createHttpRemote(async () => new Response('<html>', { status: 200 }))
  assert.equal((await malformed.status(SESSION)).error.code, 'dsh-codegraph/bad-response', 'a 200 without the declared shape is not guessed')

  const failed = createHttpRemote(async () => new Response(JSON.stringify({ ok: false, message: 'git commit failed' }), { status: 200 }))
  assert.deepEqual(await failed.init(SESSION), { ok: true, value: { ok: false, message: 'git commit failed' } }, 'a named failure is a settled answer')

  const offline = createHttpRemote(async () => { throw new TypeError('network error') })
  await assert.rejects(offline.init(SESSION), 'only a network failure rejects')
})

test('a started conversation is prompted once per page, only while the Host reports no index', async () => {
  const routes = remote({ status: () => ({ ok: true, value: { indexed: false } }) })
  const source = createPromptSource(routes, memoryStorage())
  const seen = []
  source.observable.subscribe(() => { seen.push(source.observable.getSnapshot()?.kind ?? null) })
  assert.equal(source.observable.getSnapshot(), null)
  source.check(SESSION, '/projects/app', STARTED)
  assert.deepEqual(await settle(), undefined)
  assert.deepEqual(source.observable.getSnapshot(), { kind: 'prompt', seq: 1, sessionId: SESSION, project: '/projects/app' })
  assert.deepEqual(routes.calls.status, [[SESSION]])
  assert.deepEqual(seen, ['prompt'], 'subscribers learn about the prompt once')

  source.check(SESSION, '/projects/app', STARTED)
  await settle()
  assert.equal(routes.calls.status.length, 1, 'a started conversation is asked about once')
  source.check('session-2', '/projects/other', STARTED)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 2, 'another unindexed session replaces the prompt')
})

test('a blank session, the page "new session" reopens, is asked on every visit', async () => {
  const routes = remote()
  const source = createPromptSource(routes, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'prompt')

  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 1, 'a repeated visit while the prompt is on screen changes nothing')
  assert.equal(routes.calls.status.length, 1)

  source.decline()
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 2, 'after "no" the next visit asks again')
  assert.equal(routes.calls.status.length, 2)

  source.decline()
  source.check(SESSION, '/projects/app', STARTED)
  await settle()
  assert.equal(source.observable.getSnapshot(), null, 'once its first prompt started the conversation it stays quiet')
  assert.equal(routes.calls.status.length, 2)
})

test('a repeated visit of the session being created does not bring the prompt back', async () => {
  let release
  const routes = remote({ init: () => new Promise(resolve => { release = () => resolve(CREATED) }) })
  const source = createPromptSource(routes, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  const pending = source.confirm()
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'creating')
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'creating', 'the creation in flight is not replaced')
  assert.equal(routes.calls.status.length, 1)
  release()
  await pending
  assert.equal(source.observable.getSnapshot().kind, 'created')
})

test('stays silent for an indexed project, a failed lookup, or a muted project', async () => {
  const indexed = remote({ status: () => ({ ok: true, value: { indexed: true } }) })
  const quiet = createPromptSource(indexed, memoryStorage())
  quiet.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(quiet.observable.getSnapshot(), null, 'a session whose project is indexed is not prompted')

  const originalError = console.error
  console.error = () => {}
  try {
    const refused = remote({ status: () => ({ ok: false, error: { code: 'http/403', message: 'owner access required' } }) })
    const failed = createPromptSource(refused, memoryStorage())
    failed.check(SESSION, '/projects/app', BLANK)
    await settle()
    assert.equal(failed.observable.getSnapshot(), null, 'a refused status call shows nothing instead of guessing')

    const unreachable = remote({ status: () => { throw new Error('network error') } })
    const offline = createPromptSource(unreachable, memoryStorage())
    offline.check(SESSION, '/projects/app', BLANK)
    await settle()
    assert.equal(offline.observable.getSnapshot(), null, 'a call that never reached the Host shows nothing')
  } finally {
    console.error = originalError
  }

  const muted = remote()
  const remembered = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: JSON.stringify(['/projects/app']) }))
  remembered.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(muted.calls.status.length, 0, 'a muted project does not even ask the Host')

  const sessionMuted = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: JSON.stringify([SESSION]) }))
  sessionMuted.check(SESSION, undefined, BLANK)
  await settle()
  assert.equal(muted.calls.status.length, 0, 'without a directory the mute falls back to the session')

  const fallback = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: '{not json' }))
  fallback.check('session-9', undefined, BLANK)
  await settle()
  assert.equal(fallback.observable.getSnapshot()?.project, 'session-9', 'an unreadable memory mutes nothing and a missing directory falls back to the session')
})

test('creates the index on confirm and publishes the outcome the Host reports', async () => {
  const routes = remote()
  const source = createPromptSource(routes, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  await source.confirm()
  assert.deepEqual(routes.calls.init, [[SESSION]])
  assert.deepEqual(source.observable.getSnapshot(), { kind: 'created', seq: 3 }, 'prompt, creating, then the outcome each re-key the banner')
  source.decline()
  assert.equal(source.observable.getSnapshot(), null)

  const refused = remote({ init: () => ({ ok: true, value: { ok: false, message: 'CodeGraph index was not created: git commit failed' } }) })
  const failed = createPromptSource(refused, memoryStorage())
  failed.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.deepEqual((await failed.confirm(), failed.observable.getSnapshot()), { kind: 'failed', seq: 3, message: 'CodeGraph index was not created: git commit failed' })

  const transport = remote({ init: () => ({ ok: false, error: { code: 'http/403', message: 'owner access required' } }) })
  const cancelled = createPromptSource(transport, memoryStorage())
  cancelled.check(SESSION, '/projects/app', BLANK)
  await settle()
  await cancelled.confirm()
  assert.equal(cancelled.observable.getSnapshot().message, 'http/403: owner access required')

  const offline = remote({ init: () => { throw new TypeError('network error') } })
  const gone = createPromptSource(offline, memoryStorage())
  gone.check(SESSION, '/projects/app', BLANK)
  await settle()
  const originalError = console.error
  console.error = () => {}
  try {
    await gone.confirm()
  } finally {
    console.error = originalError
  }
  assert.equal(gone.observable.getSnapshot().message, 'the Harness could not be reached')
})

test('mute remembers the prompted project, closes the prompt, and a confirm without a prompt does nothing', async () => {
  const storage = memoryStorage({ [MUTE_KEY]: JSON.stringify(['/other']) })
  const routes = remote()
  const source = createPromptSource(routes, storage)
  await source.confirm()
  assert.equal(routes.calls.init.length, 0, 'nothing runs without a prompt')
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  source.mute()
  assert.equal(source.observable.getSnapshot(), null)
  assert.deepEqual(JSON.parse(storage.getItem(MUTE_KEY)), ['/other', '/projects/app'], 'the project joins the remembered ones')
  source.check('session-2', '/projects/app', BLANK)
  await settle()
  assert.equal(routes.calls.status.length, 1, 'a new session in the muted project is not prompted')
})

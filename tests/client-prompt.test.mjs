import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPromptSource, INIT_COMMAND, MUTE_KEY } from '../src/client-prompt.ts'

const SESSION = 'session-1'
const BLANK = true
const STARTED = false

/** Storage shaped like Web Storage with the same string semantics. */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)) },
  }
}

const listed = names => ({ ok: true, value: names.map(name => ({ name })) })
const executed = result => ({ ok: true, value: { result } })

/** Commands remote answering each method from a function and counting the calls. */
function remote({ list = () => listed([]), execute = () => executed({ kind: 'success' }) } = {}) {
  const calls = { list: [], execute: [] }
  return {
    calls,
    list: async (...args) => { calls.list.push(args); return list(...args) },
    execute: async (...args) => { calls.execute.push(args); return execute(...args) },
  }
}

async function settle() {
  for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setTimeout(resolve, 0))
}

test('a started conversation is prompted once per page, only while the Host offers the init command', async () => {
  const commands = remote({ list: () => listed(['compact', INIT_COMMAND]) })
  const source = createPromptSource(commands, memoryStorage())
  const seen = []
  source.observable.subscribe(() => { seen.push(source.observable.getSnapshot()?.kind ?? null) })
  assert.equal(source.observable.getSnapshot(), null)
  source.check(SESSION, '/projects/app', STARTED)
  assert.deepEqual(await settle(), undefined)
  assert.deepEqual(source.observable.getSnapshot(), { kind: 'prompt', seq: 1, sessionId: SESSION, project: '/projects/app' })
  assert.deepEqual(commands.calls.list, [[SESSION]])
  assert.deepEqual(seen, ['prompt'], 'subscribers learn about the prompt once')

  source.check(SESSION, '/projects/app', STARTED)
  await settle()
  assert.equal(commands.calls.list.length, 1, 'a started conversation is asked about once')
  source.check('session-2', '/projects/other', STARTED)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 2, 'another unindexed session replaces the prompt')
})

test('a blank session, the page "new session" reopens, is asked on every visit', async () => {
  const commands = remote({ list: () => listed([INIT_COMMAND]) })
  const source = createPromptSource(commands, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'prompt')

  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 1, 'a repeated visit while the prompt is on screen changes nothing')
  assert.equal(commands.calls.list.length, 1)

  source.decline()
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().seq, 2, 'after "no" the next visit asks again')
  assert.equal(commands.calls.list.length, 2)

  source.decline()
  source.check(SESSION, '/projects/app', STARTED)
  await settle()
  assert.equal(source.observable.getSnapshot(), null, 'once its first prompt started the conversation it stays quiet')
  assert.equal(commands.calls.list.length, 2)
})

test('a repeated visit of the session being created does not bring the prompt back', async () => {
  let release
  const commands = remote({
    list: () => listed([INIT_COMMAND]),
    execute: () => new Promise(resolve => { release = () => resolve(executed({ kind: 'success' })) }),
  })
  const source = createPromptSource(commands, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  const pending = source.confirm()
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'creating')
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(source.observable.getSnapshot().kind, 'creating', 'the creation in flight is not replaced')
  assert.equal(commands.calls.list.length, 1)
  release()
  await pending
  assert.equal(source.observable.getSnapshot().kind, 'created')
})

test('stays silent for an indexed project, a failed lookup, or a muted project', async () => {
  const indexed = remote()
  const quiet = createPromptSource(indexed, memoryStorage())
  quiet.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(quiet.observable.getSnapshot(), null, 'a session whose project is indexed is not prompted')

  const originalError = console.error
  console.error = () => {}
  try {
    const refused = remote({ list: () => ({ ok: false, error: { code: 'gateway/lookup-not-found', message: 'no agent' } }) })
    const failed = createPromptSource(refused, memoryStorage())
    failed.check(SESSION, '/projects/app', BLANK)
    await settle()
    assert.equal(failed.observable.getSnapshot(), null, 'a failed command list shows nothing instead of guessing')

    const unreachable = remote({ list: () => { throw new Error('assembly fault') } })
    const offline = createPromptSource(unreachable, memoryStorage())
    offline.check(SESSION, '/projects/app', BLANK)
    await settle()
    assert.equal(offline.observable.getSnapshot(), null, 'a call that never reached the Host shows nothing')
  } finally {
    console.error = originalError
  }

  const muted = remote({ list: () => listed([INIT_COMMAND]) })
  const remembered = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: JSON.stringify(['/projects/app']) }))
  remembered.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.equal(muted.calls.list.length, 0, 'a muted project does not even ask the Host')
  const sessionMuted = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: JSON.stringify([SESSION]) }))
  sessionMuted.check(SESSION, undefined, BLANK)
  await settle()
  assert.equal(muted.calls.list.length, 0, 'without a directory the mute falls back to the session')

  const fallback = createPromptSource(muted, memoryStorage({ [MUTE_KEY]: '{not json' }))
  fallback.check('session-9', undefined, BLANK)
  await settle()
  assert.equal(fallback.observable.getSnapshot()?.project, 'session-9', 'an unreadable memory mutes nothing and a missing directory falls back to the session')
})

test('runs the offered command on confirm and publishes the outcome the Host reports', async () => {
  const commands = remote({ list: () => listed([INIT_COMMAND]) })
  const source = createPromptSource(commands, memoryStorage())
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  await source.confirm()
  assert.deepEqual(commands.calls.execute, [[SESSION, `/${INIT_COMMAND}`, []]])
  assert.deepEqual(source.observable.getSnapshot(), { kind: 'created', seq: 3 }, 'prompt, creating, then the outcome each re-key the banner')
  source.decline()
  assert.equal(source.observable.getSnapshot(), null)

  const refused = remote({ list: () => listed([INIT_COMMAND]), execute: () => executed({ kind: 'error', text: 'codegraph init exited with code 1' }) })
  const failed = createPromptSource(refused, memoryStorage())
  failed.check(SESSION, '/projects/app', BLANK)
  await settle()
  assert.deepEqual((await failed.confirm(), failed.observable.getSnapshot()), { kind: 'failed', seq: 3, message: 'codegraph init exited with code 1' })

  const transport = remote({ list: () => listed([INIT_COMMAND]), execute: () => ({ ok: false, error: { code: 'gateway/cancelled', message: 'cancelled' } }) })
  const cancelled = createPromptSource(transport, memoryStorage())
  cancelled.check(SESSION, '/projects/app', BLANK)
  await settle()
  await cancelled.confirm()
  assert.equal(cancelled.observable.getSnapshot().message, 'gateway/cancelled: cancelled')

  const withdrawn = remote({ list: () => listed([INIT_COMMAND]), execute: () => ({ ok: true, value: undefined }) })
  const gone = createPromptSource(withdrawn, memoryStorage())
  gone.check(SESSION, '/projects/app', BLANK)
  await settle()
  await gone.confirm()
  assert.equal(gone.observable.getSnapshot(), null, 'a command the Host withdrew means an index appeared; nothing failed')
})

test('mute remembers the prompted project, closes the prompt, and a confirm without a prompt does nothing', async () => {
  const storage = memoryStorage({ [MUTE_KEY]: JSON.stringify(['/other']) })
  const commands = remote({ list: () => listed([INIT_COMMAND]) })
  const source = createPromptSource(commands, storage)
  await source.confirm()
  assert.equal(commands.calls.execute.length, 0, 'nothing runs without a prompt')
  source.check(SESSION, '/projects/app', BLANK)
  await settle()
  source.mute()
  assert.equal(source.observable.getSnapshot(), null)
  assert.deepEqual(JSON.parse(storage.getItem(MUTE_KEY)), ['/other', '/projects/app'], 'the project joins the remembered ones')
  source.check('session-2', '/projects/app', BLANK)
  await settle()
  assert.equal(commands.calls.list.length, 1, 'a new session in the muted project is not prompted')
})

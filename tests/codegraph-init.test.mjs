import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COMMIT_MESSAGE, initProject, ignoresIndex, planGitignore, renderInitResult } from '../src/codegraph-init.ts'

const CLI = ['/usr/local/bin/codegraph']
const CWD = '/projects/app'

const ok = (stdout = '') => ({ exitCode: 0, signal: null, stdout, stderr: '' })
const fail = (stderr, exitCode = 128) => ({ exitCode, signal: null, stdout: '', stderr })

/**
 * A command runner that answers from a script in call order and records every call.
 * A script entry of `null` rejects, like a program that cannot start.
 */
function runner(script) {
  const calls = []
  const run = async (argv, cwd) => {
    calls.push({ argv, cwd })
    const reply = script[calls.length - 1]
    if (reply === undefined) throw new Error(`unexpected command ${argv.join(' ')}`)
    if (reply instanceof Error) throw reply
    return reply
  }
  return { calls, run }
}

function memoryIgnore(initial) {
  let content = initial
  const writes = []
  return {
    writes,
    readIgnore: async () => content,
    writeIgnore: async next => { writes.push(next); content = next },
  }
}

test('extends an ignore file with the index directory and leaves a sufficient one alone', () => {
  assert.deepEqual(planGitignore(undefined), { content: '.codegraph\n', created: true }, 'a missing file is created')
  assert.deepEqual(planGitignore(''), { content: '.codegraph\n', created: false })
  assert.deepEqual(planGitignore('node_modules'), { content: 'node_modules\n.codegraph\n', created: false }, 'a missing final newline is added')
  assert.deepEqual(planGitignore('dist/\n'), { content: 'dist/\n.codegraph\n', created: false })
  assert.deepEqual(planGitignore('dist\r\n.env\r\n'), { content: 'dist\r\n.env\r\n.codegraph\r\n', created: false }, 'the file keeps its own line endings')
  for (const existing of ['.codegraph', '/.codegraph', '.codegraph/', '/.codegraph/', 'dist\n  .codegraph  \n']) {
    assert.equal(planGitignore(existing), undefined, `${JSON.stringify(existing)} already ignores the index`)
  }
  assert.deepEqual(planGitignore('# .codegraph\nnode_modules'), { content: '# .codegraph\nnode_modules\n.codegraph\n', created: false }, 'a comment does not count')
  assert.ok(ignoresIndex(' .codegraph/ '), 'surrounding whitespace is tolerated')
  assert.ok(!ignoresIndex('node_modules'))
})

test('runs codegraph init non-interactively in the project, then records the ignore file in Git', async () => {
  const commands = runner([ok('indexed 12 files'), ok('true'), ok(), ok('[main abc1234] chore'), ok('abc1234\n')])
  const ignore = memoryIgnore('dist\n')
  const outcome = await initProject({ run: commands.run, ...ignore }, { command: CLI, cwd: CWD })
  assert.deepEqual(commands.calls.map(call => call.argv), [
    [...CLI, 'init', '--yes', CWD],
    ['git', 'rev-parse', '--is-inside-work-tree'],
    ['git', 'add', '--', '.gitignore'],
    ['git', 'commit', '-m', COMMIT_MESSAGE, '--', '.gitignore'],
    ['git', 'rev-parse', '--short', 'HEAD'],
  ])
  assert.ok(commands.calls.every(call => call.cwd === CWD))
  assert.deepEqual(ignore.writes, ['dist\n.codegraph\n'])
  assert.deepEqual(outcome, { kind: 'created', ignore: 'updated', commit: { kind: 'committed', hash: 'abc1234' } })
  assert.equal(
    renderInitResult(outcome, CWD),
    `CodeGraph index created in ${CWD}. .gitignore updated. Committed .gitignore as abc1234 ("${COMMIT_MESSAGE}").`,
  )
})

test('reports a failed init with its exit status and output, touching neither the ignore file nor Git', async () => {
  const commands = runner([{ exitCode: 1, signal: null, stdout: '', stderr: 'Error: not a project\n' }])
  const ignore = memoryIgnore(undefined)
  const outcome = await initProject({ run: commands.run, ...ignore }, { command: CLI, cwd: CWD })
  assert.equal(commands.calls.length, 1)
  assert.deepEqual(ignore.writes, [])
  assert.deepEqual(outcome, { kind: 'failed', reason: 'codegraph init exited with code 1: Error: not a project' })
  assert.equal(renderInitResult(outcome, CWD), 'CodeGraph index was not created: codegraph init exited with code 1: Error: not a project')
  const signalled = runner([{ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' }])
  assert.match((await initProject({ run: signalled.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD })).reason, /signal SIGTERM/)
})

test('creates the ignore file outside a Git work tree without committing', async () => {
  const commands = runner([ok(), fail('fatal: not a git repository')])
  const ignore = memoryIgnore(undefined)
  const outcome = await initProject({ run: commands.run, ...ignore }, { command: CLI, cwd: CWD })
  assert.equal(commands.calls.length, 2, 'no commit is attempted outside a repository')
  assert.deepEqual(ignore.writes, ['.codegraph\n'])
  assert.deepEqual(outcome.commit, { kind: 'skipped', reason: `${CWD} is not inside a Git work tree` })
  assert.equal(outcome.ignore, 'created')
  assert.equal(renderInitResult(outcome, CWD), `CodeGraph index created in ${CWD}. .gitignore created. No commit: ${CWD} is not inside a Git work tree.`)
})

test('leaves an ignore file that already ignores the index untouched and commits nothing', async () => {
  const commands = runner([ok()])
  const ignore = memoryIgnore('dist\n.codegraph\n')
  const outcome = await initProject({ run: commands.run, ...ignore }, { command: CLI, cwd: CWD })
  assert.equal(commands.calls.length, 1)
  assert.deepEqual(ignore.writes, [])
  assert.deepEqual(outcome.commit, { kind: 'skipped', reason: 'the ignore file already ignored the index directory' })
  assert.equal(renderInitResult(outcome, CWD), `CodeGraph index created in ${CWD}. .gitignore already ignored .codegraph. No commit: the ignore file already ignored the index directory.`)
})

test('keeps the index and names the Git failure when the commit is refused', async () => {
  const commands = runner([ok(), ok('true'), ok(), fail('fatal: unable to auto-detect email address'), ok('abc1234')])
  const outcome = await initProject({ run: commands.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD })
  assert.deepEqual(outcome.commit, { kind: 'failed', reason: 'git commit exited with code 128: fatal: unable to auto-detect email address' })
  assert.equal(outcome.kind, 'created')
  assert.equal(renderInitResult(outcome, CWD), `CodeGraph index created in ${CWD}. .gitignore created. Commit failed: git commit exited with code 128: fatal: unable to auto-detect email address`)
  const nothing = runner([ok(), ok('true'), ok(), { exitCode: 1, signal: null, stdout: 'nothing to commit, working tree clean', stderr: '' }])
  assert.deepEqual((await initProject({ run: nothing.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD })).commit, { kind: 'skipped', reason: 'nothing to commit' })
  const addFailure = runner([ok(), ok('true'), fail('error: .gitignore is ignored')])
  assert.deepEqual((await initProject({ run: addFailure.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD })).commit, { kind: 'failed', reason: 'git add exited with code 128: error: .gitignore is ignored' })
})

test('reports an ignore file that cannot be written without undoing the index', async () => {
  const commands = runner([ok()])
  const outcome = await initProject({
    run: commands.run,
    readIgnore: async () => { throw new Error('EACCES: .gitignore') },
    writeIgnore: async () => { assert.fail('nothing is written when the file cannot be read') },
  }, { command: CLI, cwd: CWD })
  assert.deepEqual(outcome, {
    kind: 'created', ignore: 'failed', ignoreError: 'EACCES: .gitignore',
    commit: { kind: 'skipped', reason: 'the ignore file was not updated' },
  })
  assert.equal(renderInitResult(outcome, CWD), `CodeGraph index created in ${CWD}. .gitignore could not be updated: EACCES: .gitignore. No commit: the ignore file was not updated.`)
})

test('a command that cannot start rejects, and an aborted signal stops the flow before it starts', async () => {
  const missing = runner([new Error('subprocess-local: command "codegraph" was not found on PATH')])
  await assert.rejects(initProject({ run: missing.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD }), /not found on PATH/)
  const control = new AbortController()
  control.abort(new Error('prompt dismissed'))
  const idle = runner([])
  await assert.rejects(initProject({ run: idle.run, ...memoryIgnore(undefined) }, { command: CLI, cwd: CWD }, control.signal), /prompt dismissed/)
  assert.equal(idle.calls.length, 0)
})

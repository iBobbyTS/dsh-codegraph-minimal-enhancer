import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = process.cwd()
const scratchRoot = resolve('.agent-work/tmp')
mkdirSync(scratchRoot, { recursive: true })
const scratch = mkdtempSync(join(scratchRoot, 'check-dist-'))
const release = realpathSync(scratch)
try {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  // Rebuild from this working tree's candidate sources in isolation; lib/ is never rebuilt in place here.
  for (const name of ['src', 'scripts', 'package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE']) {
    cpSync(join(root, name), join(scratch, name), { recursive: true })
  }
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  run('pnpm', ['install', '--offline', '--frozen-lockfile'])
  run('pnpm', ['build:runtime'])
  const digest = directory => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => [relative(directory, path), createHash('sha256').update(readFileSync(path)).digest('hex')]))
  assert.deepEqual(digest(join(root, 'lib')), digest(join(scratch, 'lib')), 'lib must match an isolated rebuild')

  const bundle = readFileSync(join(scratch, manifest.exports['.']), 'utf8')
  for (const shared of ['@deepseek-ai/dsh-llm', '@deepseek-ai/schemastery']) {
    assert.ok(bundle.includes(`from "${shared}"`), `lib/index.js must import the host-shared ${shared} instead of bundling it`)
  }

  const tarball = run('pnpm', ['pack']).trim().split('\n').at(-1)
  const packed = run('tar', ['-tzf', tarball]).trim().split('\n')
  for (const name of [manifest.exports['.'], manifest.exports['./icon'], manifest.dsh.bundle.patch, './lib/index.js.map', './locale/en.json', './locale/zh.json', './README.md', './LICENSE']) {
    assert.ok(packed.includes('package/' + name.slice(2)), `Missing delivery file: ${name}`)
  }
  const allowed = new Set(['package/package.json', 'package/cordis.patch.yml', 'package/README.md', 'package/LICENSE', 'package/icon.svg', 'package/locale/en.json', 'package/locale/zh.json'])
  assert.ok(packed.every(path => allowed.has(path) || path.startsWith('package/lib/') || path.startsWith('package/src/')), `Unexpected packed file: ${packed.filter(path => !allowed.has(path) && !path.startsWith('package/lib/') && !path.startsWith('package/src/')).join(', ')}`)
  const packedManifest = JSON.parse(run('tar', ['-xOzf', tarball, 'package/package.json']))
  assert.deepEqual(packedManifest.exports, manifest.exports)
  assert.equal(packedManifest.dsh.bundle.patch, manifest.dsh.bundle.patch)
  const patch = run('tar', ['-xOzf', tarball, 'package/cordis.patch.yml'])
  assert.ok(patch.includes('name: ' + manifest.name), 'bundle patch must activate this package by name')

  // The delivered Host entry must expose the loader contract.
  const entry = await import(join(scratch, manifest.exports['.']))
  assert.equal(entry.name, manifest.name)
  assert.equal(typeof entry.apply, 'function')
  assert.deepEqual(entry.inject, ['agents', 'tools', 'fs', 'workingDirectory', 'systemPrompt'])
  console.log('Verified isolated rebuild, external host imports, packed contents, and Host entry contract.')
} finally {
  assert.ok(release.startsWith(realpathSync(scratchRoot) + '/check-dist-'))
  // Finder may drop a .DS_Store into the scratch directory while it is being removed.
  rmSync(release, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

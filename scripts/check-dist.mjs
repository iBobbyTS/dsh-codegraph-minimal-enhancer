import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import assert from 'node:assert/strict'
import vm from 'node:vm'

const root = process.cwd()
const scratchRoot = resolve('.agent-work/tmp')
mkdirSync(scratchRoot, { recursive: true })
const scratch = mkdtempSync(join(scratchRoot, 'check-dist-'))
const release = realpathSync(scratch)
try {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  // Rebuild from this working tree's candidate sources in isolation; lib/ is never rebuilt in place here.
  for (const name of ['src', 'scripts', 'tests', 'package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json', 'locale', 'icon.svg', 'README.md', 'LICENSE']) {
    cpSync(join(root, name), join(scratch, name), { recursive: true })
  }
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  run('pnpm', ['install', '--offline', '--frozen-lockfile'])
  run('pnpm', ['build:runtime'])
  run('pnpm', ['typecheck'])
  run('pnpm', ['test'])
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
  for (const name of [manifest.exports['.'], manifest.exports['./client'], manifest.exports['./icon'], manifest.dsh.bundle.patch, './lib/index.js.map', './lib/client.js.map', './locale/en.json', './locale/zh.json', './README.md', './LICENSE']) {
    assert.ok(packed.includes('package/' + name.slice(2)), `Missing delivery file: ${name}`)
  }
  const allowed = new Set(['package/package.json', 'package/cordis.patch.yml', 'package/README.md', 'package/LICENSE', 'package/icon.svg', 'package/locale/en.json', 'package/locale/zh.json'])
  assert.ok(packed.every(path => allowed.has(path) || path.startsWith('package/lib/') || path.startsWith('package/src/')), `Unexpected packed file: ${packed.filter(path => !allowed.has(path) && !path.startsWith('package/lib/') && !path.startsWith('package/src/')).join(', ')}`)
  const packedManifest = JSON.parse(run('tar', ['-xOzf', tarball, 'package/package.json']))
  assert.deepEqual(packedManifest.exports, manifest.exports)
  assert.deepEqual(packedManifest.dsh, manifest.dsh)
  assert.equal(packedManifest.dsh.client.platform, 'web', 'the Client half must declare the web platform')
  const patch = run('tar', ['-xOzf', tarball, 'package/cordis.patch.yml'])
  assert.ok(patch.includes('name: ' + manifest.name), 'bundle patch must activate this package by name')

  // The delivered Host entry must expose the loader contract.
  const entry = await import(join(scratch, manifest.exports['.']))
  assert.equal(entry.name, manifest.name)
  assert.equal(typeof entry.apply, 'function')
  assert.deepEqual(entry.inject, ['agents', 'tools', 'fs', 'workingDirectory', 'systemPrompt'])

  // The delivered Client bundle must register the package's lazy factory and,
  // once materialized, plug into the browser services without a real React.
  const client = readFileSync(join(scratch, manifest.exports['./client']), 'utf8')
  assert.ok(client.startsWith(`window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`), 'lib/client.js must open with the DSH 0.2.2 module registration named after the package')
  assert.ok(client.includes('require("react")') && client.includes('require("react-dom")'), 'React must come from the browser module table')
  assert.ok(!/\/\*!\s*react|React\.createElement\s*=\s*/.test(client), 'no second React copy may be bundled')
  const appended = []
  const document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', remove() { appended.splice(appended.indexOf(this), 1) } }),
    head: { appendChild: tag => { appended.push(tag) } },
  }
  let registration
  vm.runInNewContext(client, { window: { __ModuleLoader__: { load: value => { registration = value } } }, document }, { filename: 'client.js' })
  assert.equal(registration.id, manifest.name)
  const requireStub = specifier => {
    assert.ok(['react', 'react-dom'].includes(specifier), `unexpected module request ${specifier}`)
    return new Proxy({}, { get: () => () => undefined })
  }
  const plugin = registration.factory(requireStub)
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'remote', 'remote.commands', 'slots'])
  assert.equal(typeof plugin.apply, 'function')

  const injected = []
  const dictionaries = {}
  const notices = []
  const commands = {
    list: async () => ({ ok: true, value: [{ name: 'compact' }, { name: 'codegraph-init' }] }),
    execute: async () => ({ ok: true, value: { result: { kind: 'success', text: 'created' } } }),
  }
  const disposers = []
  plugin.apply({
    effect: callback => { const dispose = callback(); disposers.push(dispose); return dispose },
    locale: { register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} } },
    slots: {
      inject: (key, callback) => { injected.push([key, callback()]); return () => {} },
      register: (options, component) => ({ options, component }),
    },
    remote: { commands },
  })
  assert.deepEqual(injected.map(([key]) => key), ['shell.overlay', 'conversation.input.overlay'])
  const [overlay, trigger] = injected.map(([, registered]) => registered)
  assert.equal(overlay.options.name, 'shell.overlay')
  assert.equal(trigger.options.name, 'conversation.input.overlay')
  assert.equal(typeof overlay.component, 'function')
  assert.equal(typeof trigger.component, 'function')
  const namespace = dictionaries[overlay.options.locale]
  for (const locale of ['en', 'zh']) {
    for (const key of ['prompt.title', 'prompt.create', 'prompt.decline', 'prompt.mute', 'prompt.created', 'prompt.failed']) {
      assert.equal(typeof namespace[locale][key], 'string', `${locale} copy for ${key}`)
    }
  }
  const overlayFace = overlay.options.inject()
  for (const member of ['confirm', 'decline', 'mute', 'dismiss']) assert.equal(typeof overlayFace[member], 'function')
  assert.deepEqual(Object.keys(overlayFace.hooks), ['notice'], 'the prompt state reaches the entry as one observable')
  assert.equal(typeof overlayFace.hooks.notice.subscribe(() => {}), 'function')
  assert.equal(typeof trigger.options.inject('session-1').check, 'function', 'the trigger learns its session from the renderer')
  assert.equal(appended.length, 1, 'one stylesheet tag serves the whole page')
  assert.equal(appended[0].dataset.pluginCss, 'dsh-codegraph/prompt')
  assert.match(appended[0].textContent, /--dsw-alias-toast-bg/, 'the stylesheet reads theme tokens only')
  for (const dispose of disposers.splice(0).reverse()) dispose()
  assert.deepEqual(appended, [], 'disposing the plugin removes its stylesheet')
  console.log('Verified isolated rebuild, typecheck and tests, external host imports, packed contents, and both loading contracts.')
} finally {
  assert.ok(release.startsWith(realpathSync(scratchRoot) + '/check-dist-'))
  // Finder may drop a .DS_Store into the scratch directory while it is being removed.
  rmSync(release, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

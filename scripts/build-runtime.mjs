import { readFile } from 'node:fs/promises'
import { build } from 'tsdown'

// The host provides these packages as shared instances, so they stay external
// instead of being copied into the plugin.
const HOST_SHARED = ['@deepseek-ai/dsh-llm', '@deepseek-ai/schemastery']
// The browser module table supplies React to every plugin bundle.
const BROWSER_SHARED = ['react', 'react-dom']

// Host entry: plain ESM that the Loader imports.
await build({
  entry: { index: 'src/index.ts' }, outDir: 'lib', platform: 'node',
  target: 'node24', format: 'esm', outExtensions: () => ({ js: '.js' }), sourcemap: true, dts: false, clean: true,
  deps: { neverBundle: HOST_SHARED },
})

// Browser entry: the Client module system loads a CommonJS factory whose id is
// the package name (DSH 0.2.2 `window.__ModuleLoader__.load`), with the
// platform modules resolved through the `require` it hands in.
const manifest = JSON.parse(await readFile('package.json', 'utf8'))
await build({
  entry: { client: 'src/client.ts' }, outDir: 'lib', platform: 'browser',
  target: 'es2022', format: 'cjs', outExtensions: () => ({ js: '.js' }), sourcemap: true, dts: false, clean: false,
  deps: { neverBundle: BROWSER_SHARED },
  banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;`,
  footer: 'return module.exports; } });',
})

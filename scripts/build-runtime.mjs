import { build } from 'tsdown'

// Host-only bundle. The host provides these packages as shared instances, so
// they stay external instead of being copied into the plugin.
await build({
  entry: { index: 'src/index.ts' }, outDir: 'lib', platform: 'node',
  target: 'node24', format: 'esm', outExtensions: () => ({ js: '.js' }), sourcemap: true, dts: false, clean: true,
  deps: { neverBundle: ['@deepseek-ai/dsh-llm', '@deepseek-ai/schemastery'] },
})

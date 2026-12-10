// Bundles the widget into one file: widget/dist/chadder.js (FR-1, NFR: up to 50 KB gzipped).
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const outfile = 'widget/dist/chadder.js'
await build({
  entryPoints: ['widget/src/index.tsx'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2019'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  outfile,
  legalComments: 'none',
})
const size = gzipSync(readFileSync(outfile)).length
console.log(`${outfile}: ${(size / 1024).toFixed(1)} KB gzipped`)
if (size > 50 * 1024) {
  console.error('The widget is over the 50 KB gzipped budget')
  process.exit(1)
}

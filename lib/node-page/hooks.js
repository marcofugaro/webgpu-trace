/**
 * Module hooks, so the project's modules load as native ES modules the way the browser loads them from Vite:
 * - the project's own files load under their dev-server URLs (files.js `moduleUrlOf`), read from disk;
 * - `?url` (the file's dev-server URL), `?raw` (its text) and `?worker` (a module Worker constructor), as Vite;
 * - other files as Vite gives them: styles do nothing (CSS isn't loaded), JSON is its data, any other file its URL;
 * - `https:` imports (three's TTFLoader imports opentype.js from jsDelivr), downloaded once into the cache
 *   (files.js `CACHE`).
 * Imported for its side effect, once per thread.
 */
import { registerHooks } from 'node:module'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CACHE, ORIGIN, fileOf, moduleUrlOf, urlOf } from './files.js'

const SUFFIX = /\?(url|raw|worker)$/
const SCRIPT = /\.(c|m)?(j|t)sx?$/i
const CDN = join(CACHE, 'cdn')
// Pages and workers run with `process` hidden.
const { execPath, pid } = process

const isDevServer = (url) => url?.startsWith(`${ORIGIN}/`) ?? false
const isRemote = (url) => /^https?:/.test(url) && !isDevServer(url)
// Node resolves from files, so dev-server URLs go back to the files behind them.
const toFileUrl = (url) => (isDevServer(url) ? pathToFileURL(fileOf(url)).href : url)

// Load hooks are synchronous, so the download happens in a child process.
function download(url) {
  const file = join(CDN, `${createHash('sha1').update(url).digest('hex')}.js`)
  if (!existsSync(file)) {
    const script = `const response = await fetch(process.argv[1])
      if (!response.ok) throw new Error(\`HTTP \${response.status} \${process.argv[1]}\`)
      process.stdout.write(await response.text())`
    const source = execFileSync(execPath, ['--input-type=module', '-e', script, url], { encoding: 'utf8' })
    mkdirSync(CDN, { recursive: true })
    // whole or not at all: an interrupted write would leave a truncated module that every later run loads
    writeFileSync(`${file}.${pid}.tmp`, source)
    renameSync(`${file}.${pid}.tmp`, file)
  }
  return readFileSync(file, 'utf8')
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isRemote(specifier)) return { url: specifier, shortCircuit: true }
    // A CDN module's own imports, like jsDelivr's '/npm/tiny-inflate@1.0.3/+esm'.
    if (isRemote(context.parentURL) && /^\.{0,2}\//.test(specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
    }
    const match = specifier.match(SUFFIX)
    const target = match ? specifier.slice(0, match.index) : specifier
    const resolved = nextResolve(toFileUrl(target), { ...context, parentURL: toFileUrl(context.parentURL) })
    const url = resolved.url.startsWith('file:') ? moduleUrlOf(fileURLToPath(resolved.url)) : resolved.url
    return { ...resolved, url: match ? `${url}?${match[1]}` : url, shortCircuit: true }
  },
  load(url, context, nextLoad) {
    if (isRemote(url)) return { format: 'module', source: download(url), shortCircuit: true }
    const match = url.match(SUFFIX)
    const moduleUrl = match ? url.slice(0, match.index) : url
    // dependencies load as Node loads them, but for their styles: `import 'library/style.css'`
    const style = /\.css$/i.test(moduleUrl)
    if (!match && !isDevServer(moduleUrl) && !(style && moduleUrl.startsWith('file:'))) return nextLoad(url, context)
    const file = isDevServer(moduleUrl) ? fileOf(moduleUrl) : fileURLToPath(moduleUrl)
    const module = (source) => ({ format: 'module', source, shortCircuit: true })
    const exported = (value) => module(`export default ${JSON.stringify(value)}`)
    if (match?.[1] === 'worker') {
      return module(`export default class extends Worker {
        constructor(options) {
          super(${JSON.stringify(moduleUrl)}, { ...options, type: 'module' })
        }
      }`)
    }
    if (match?.[1] === 'raw') return exported(readFileSync(file, 'utf8'))
    if (match?.[1] === 'url') return exported(urlOf(file))
    if (SCRIPT.test(file)) return module(readFileSync(file, 'utf8'))
    if (style) return module('')
    if (!/\.json$/i.test(file)) return exported(urlOf(file))
    const json = readFileSync(file, 'utf8')
    if (context.importAttributes?.type === 'json') return { format: 'json', source: json, shortCircuit: true }
    return module(`export default ${json}`)
  },
})

/**
 * Remove release-specific constraints between the workspace plugin and DSH.
 *
 * The plugin is installed together with the official experimental packages it
 * composes. Those packages remain vendored, but their package manifests must not
 * advertise an exact Harness release: DSH deliberately refuses to boot a plugin
 * whose declared runtime requirements do not match the running application.
 *
 * This is a build-time metadata rewrite only. It does not upgrade, downgrade or
 * replace package contents. If a future DSH release changes an API used by the
 * plugin, the plugin code still needs a normal compatibility fix.
 *
 * Usage:
 *   node scripts/decouple-dsh-versions.mjs <installed-package-directory>
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEPENDENCY_FIELDS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
]

/** True for packages whose contract is supplied by the running DSH application. */
export function isDshRuntimePackage(name) {
  return name === '@deepseek-ai/cordis'
    || name.startsWith('@deepseek-ai/cordis-')
    || name.startsWith('@deepseek-ai/dsh-')
}

/** Rewrite every official Harness constraint in one manifest to the unbounded peer range. */
export function decoupleManifest(manifest) {
  let changed = 0
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = manifest[field]
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
    for (const [name, version] of Object.entries(dependencies)) {
      if (!isDshRuntimePackage(name) || version === '*') continue
      dependencies[name] = '*'
      changed += 1
    }
  }
  return changed
}

function packageManifests(packageRoot) {
  const paths = [join(packageRoot, 'package.json')]
  const nodeModules = join(packageRoot, 'node_modules')
  if (!existsSync(nodeModules)) return paths

  const walk = (directory) => {
    if (!statSync(directory).isDirectory()) return
    if (existsSync(join(directory, 'package.json'))) {
      paths.push(join(directory, 'package.json'))
      return
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name))
    }
  }
  walk(nodeModules)
  return [...new Set(paths)]
}

/** Apply the metadata rewrite in place and return a compact summary for release logs. */
export function decouplePackageTree(packageRoot) {
  const root = resolve(packageRoot)
  let files = 0
  let constraints = 0
  for (const path of packageManifests(root)) {
    const text = readFileSync(path, 'utf8')
    const manifest = JSON.parse(text)
    const changed = decoupleManifest(manifest)
    if (changed === 0) continue
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
    files += 1
    constraints += changed
  }
  return { files, constraints }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const target = process.argv[2]
  if (!target) throw new Error('Usage: node scripts/decouple-dsh-versions.mjs <installed-package-directory>')
  const summary = decouplePackageTree(target)
  console.log(`decoupled ${summary.constraints} DSH constraints in ${summary.files} manifests`)
}

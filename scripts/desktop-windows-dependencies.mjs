import { cp, mkdir, readFile, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

/** Materialized node_modules: portable on Windows without symlinks or Developer Mode. */
export async function copyWindowsDesktopDependencies(repo, target) {
  const packages = [], omitted = []
  const copied = new Map()
  const excluded = new Set(['@deepseek-ai/dsh', '@opencode-ai/plugin', '@agentclientprotocol/sdk', '@anthropic-ai/sandbox-runtime', 'shell-quote'])
  function find(base, name) {
    for (let at = base; ; at = dirname(at)) {
      const candidate = join(at, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) return candidate
      if (dirname(at) === at) throw new Error(`Missing installed dependency: ${name}`)
    }
  }
  const roots = new Map()
  for (const name of ['types', 'security', 'local-workspace', 'local-runtime', 'runtime-executor']) roots.set(`@synbeat/${name}`, await realpath(join(repo, 'packages', name)))
  for (const name of ['ws', 'fflate']) roots.set(name, await realpath(find(join(repo, 'packages/desktop'), name)))
  async function copy(source, destination, ancestors) {
    source = await realpath(source)
    if(copied.get(destination)===source)return
    if(copied.has(destination))throw new Error('Conflicting portable package destination.')
    copied.set(destination,source)
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    await mkdir(destination, { recursive: true })
    if (source.startsWith(join(repo, 'packages') + sep)) {
      await cp(join(source, 'package.json'), join(destination, 'package.json'))
      await cp(join(source, 'dist'), join(destination, 'dist'), { recursive: true, dereference: true,
        filter: path => !relative(source, path).split(sep).includes('node_modules') && !relative(source, path).split(sep).includes('vendor') })
    } else await cp(source, destination, { recursive: true, dereference: true, filter: path => !relative(source, path).split(sep).includes('node_modules') })
    packages.push({ name: manifest.name, version: manifest.version, path: relative(target, destination).split(sep).join('/') })
    const next = new Map(ancestors); next.set(manifest.name, source)
    for (const name of Object.keys({ ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies })) {
      if (excluded.has(name)) { omitted.push({ from: manifest.name, name, reason: 'Not supported in the Windows Pi preview' }); continue }
      let dependency
      try { dependency = await realpath(find(source, name)) }
      catch (error) {
        if (manifest.optionalDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional) { omitted.push({ from: manifest.name, name, reason: 'Optional dependency unavailable' }); continue }
        throw error
      }
      if (roots.get(name) === dependency || ancestors.get(name) === dependency) continue
      if(!roots.has(name)){
        roots.set(name,dependency)
        await copy(dependency,join(target,'node_modules',name),new Map())
        continue
      }
      await copy(dependency, join(destination, 'node_modules', name), next)
    }
  }
  for (const [name, source] of roots) await copy(source, join(target, 'node_modules', name), new Map())
  return { packages, omitted }
}

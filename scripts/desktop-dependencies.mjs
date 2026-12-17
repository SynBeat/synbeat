import { cp, mkdir, readFile, realpath, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, sep } from 'node:path'

/** Copy the installed, locked dependency graph. No install scripts, dev dependencies or host links. */
export async function copyDesktopDependencies(repo, target) {
  const installed = new Map(), packages = [], omitted = []
  function find(base, name) {
    for (let at = base; ; at = dirname(at)) {
      const candidate = join(at,'node_modules',name)
      if (existsSync(join(candidate,'package.json'))) return candidate
      if (dirname(at) === at) return undefined
    }
  }
  async function link(base, name, dest) {
    const path = join(base,'node_modules',name)
    await mkdir(dirname(path),{recursive:true})
    await symlink(relative(dirname(path),dest),path)
  }
  async function copy(source) {
    source = await realpath(source)
    if (installed.has(source)) return installed.get(source)
    const manifest = JSON.parse(await readFile(join(source,'package.json'),'utf8'))
    const id = createHash('sha256').update(relative(repo,source)).digest('hex').slice(0,16)
    const dest = join(target,'.packages',id)
    installed.set(source,dest)
    packages.push({name:manifest.name,version:manifest.version,license:manifest.license || 'SEE PACKAGE LICENSE',path:relative(target,dest)})
    if (source.startsWith(join(repo,'packages')+sep)) {
      await mkdir(dest,{recursive:true})
      await cp(join(source,'package.json'),join(dest,'package.json'))
      await cp(join(source,'dist'),join(dest,'dist'),{recursive:true,verbatimSymlinks:true,filter:path=>{
        const part=relative(source,path)
        return !part.split(sep).includes('node_modules')
      }})
    } else {
      await cp(source,dest,{recursive:true,verbatimSymlinks:true,filter:path=>!relative(source,path).split(sep).includes('node_modules')})
    }
    for (const name of Object.keys({...manifest.peerDependencies,...manifest.dependencies,...manifest.optionalDependencies})) {
      const dependency = find(source,name)
      if (!dependency) {
        if (manifest.optionalDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional) { omitted.push({from:manifest.name,name,reason:'Optional dependency not installed for this platform'}); continue }
        throw new Error(`Missing installed dependency: ${manifest.name} -> ${name}`)
      }
      await link(dest,name,await copy(dependency))
    }
    return dest
  }
  for (const name of ['types','security','local-workspace','local-runtime','runtime-executor']) {
    await link(target,`@synbeat/${name}`,await copy(join(repo,'packages',name)))
  }
  await link(target,'@deepseek-ai/dsh',await copy(find(join(repo,'packages/harness'),'@deepseek-ai/dsh')))
  const desktop = join(repo,'packages/desktop')
  for (const name of ['ws','fflate']) await link(target,name,await copy(find(desktop,name)))
  // DSH's shared native loader resolves platform packages from its own module,
  // rather than the requesting addon's declared optional-dependency directory.
  for(const item of packages.filter(item=>item.name==='node-addon-require-builtin-darwin-arm64'||item.name==='@deepseek-ai/node-addon-system-darwin-arm64'))await link(target,item.name,join(target,item.path))
  await mkdir(join(target,'licenses'),{recursive:true})
  await cp(join(repo,'LICENSE'),join(target,'licenses','SynBeat-LICENSE')).catch(error=>{if(error.code!=='ENOENT')throw error})
  return {packages,omitted}
}

import pkg from '../packages/desktop/package.json' with { type: 'json' }

export const version = pkg.version
if (!/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)) throw Error('Expected desktop version x.y.z')
const repository = process.env.SYNBEAT_RELEASE_REPOSITORY || 'SynBeat/synbeat'
if (!/^[\w-]+\/[\w.-]+$/.test(repository) || ['.', '..'].includes(repository.split('/')[1])) throw Error('Invalid repository')
export const releaseBase = 'https://github.com/' + repository + '/releases/download/'

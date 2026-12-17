import {EventEmitter} from 'node:events'
import {describe,it,expect,vi} from 'vitest'
import {installUpdateControl} from './updates.js'
function fixture(trustedDistribution=true,feed='https://updates.example/releases'){
 const updater=Object.assign(new EventEmitter(),{setFeedURL:vi.fn(),checkForUpdates:vi.fn(),quitAndInstall:vi.fn()})
 const busy=vi.fn(()=>false),prepareInstall=vi.fn(async()=>{}),notice=vi.fn(async()=>{}),confirmInstall=vi.fn(async()=>true)
 return{updater,busy,prepareInstall,notice,confirmInstall,control:installUpdateControl({updater,feed,trustedDistribution,busy,prepareInstall,notice,confirmInstall})}
}
describe('native update lifecycle',()=>{
 it('never enables preview or unsafe feeds',async()=>{for(const [trusted,feed]of [[false,'https://updates.example'],[true,'http://updates.example'],[true,'https://user:secret@updates.example']]as const){const f=fixture(trusted,feed);await f.control.check();expect(f.updater.setFeedURL).not.toHaveBeenCalled();expect(f.updater.checkForUpdates).not.toHaveBeenCalled()}})
 it('deduplicates checks until a terminal event',async()=>{const f=fixture();await f.control.check();await f.control.check();expect(f.updater.checkForUpdates).toHaveBeenCalledOnce();f.updater.emit('error');await f.control.check();expect(f.updater.checkForUpdates).toHaveBeenCalledTimes(2)})
 it('does not interrupt active work and waits for cleanup before installation',async()=>{const f=fixture();f.busy.mockReturnValue(true);f.updater.emit('update-downloaded');await vi.waitFor(()=>expect(f.notice).toHaveBeenCalled());expect(f.updater.quitAndInstall).not.toHaveBeenCalled();f.busy.mockReturnValue(false);let finish!:()=>void;f.prepareInstall.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));const waiting=f.control.check();await vi.waitFor(()=>expect(f.prepareInstall).toHaveBeenCalled());expect(f.updater.quitAndInstall).not.toHaveBeenCalled();finish();await waiting;expect(f.updater.quitAndInstall).toHaveBeenCalledOnce()})
 it('respects declining installation',async()=>{const f=fixture();f.confirmInstall.mockResolvedValue(false);f.updater.emit('update-downloaded');await vi.waitFor(()=>expect(f.confirmInstall).toHaveBeenCalled());expect(f.prepareInstall).not.toHaveBeenCalled();expect(f.updater.quitAndInstall).not.toHaveBeenCalled()})
})

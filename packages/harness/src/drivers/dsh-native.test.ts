import type { AgentConfig, RuntimeSessionRef } from '@synbeat/types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DshAcpDriver } from './dsh-acp.js'
import { installedDshBin } from './dsh-util.js'

/** Live conformance for the pinned production runtime; no model call is made. */
const tracks = [{ label: 'pinned 0.2.0-rc.2', bin: installedDshBin() }]

const created: string[] = []
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

afterAll(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

function agentConfig(bin: string, organizationId: string): AgentConfig {
  return {
    id: 'compat-agent',
    name: 'Compat Agent',
    harnessKind: 'dsh',
    llmProvider: 'deepseek',
    llmModel: '',
    // llmModel 为空 → 不写 provider/model patch，不触任何 API；
    // dshBin 把本轨道的二进制指进来，worker key 随之隔离。
    harnessConfig: { kind: 'dsh', organizationId, dshBin: bin },
    capabilities: [],
    createdBy: 'compat',
    createdAt: new Date().toISOString(),
  }
}

for (const track of tracks) {
  describe(`DSH ACP live conformance · ${track.label}`, { timeout: 180_000 }, () => {
    let driver: DshAcpDriver
    let workspace: string

    beforeAll(async () => {
      driver = new DshAcpDriver()
      // DSH Home 独立临时目录，不在仓库内留下租户存储，也不与冒烟脚本互踩。
      process.env.SYNBEAT_DSH_HOME = await tempDir(`synbeat-dsh-compat-${track.label.replace(/[^a-z0-9]+/gi, '-')}-`)
      workspace = await tempDir('synbeat-dsh-compat-ws-')
    })

    afterAll(() => {
      delete process.env.SYNBEAT_DSH_HOME
    })

    it('completes the ACP initialize handshake and session/new', async () => {
      const ref = await driver.createSession({ agentConfig: agentConfig(track.bin, `compat-${track.label}`), systemSessionId: `compat-${track.label}-1`, workspace })
      expect(ref.type).toBe('dsh')
      expect(ref.metadata?.transport).toBe('acp-v1')
      expect(typeof ref.id).toBe('string')
      // 走到这一步 = initialize（含 PROTOCOL_VERSION 协商）+ session/new +
      // configOptions 读取全部成功；close 同时验证会话生命周期收尾。
      await driver.closeSession(ref)
    })

    it('resumes a native session across client restarts', async () => {
      const first = await driver.createSession({ agentConfig: agentConfig(track.bin, `compat-${track.label}`), systemSessionId: `compat-${track.label}-2`, workspace })
      await driver.closeSession(first)
      // closeSession 释放底层 ACP 连接；用同一 native id 重建即走 session/resume，
      // 验证同版本会话日志在客户端重启后的可恢复性。
      const second = await driver.createSession({
        agentConfig: agentConfig(track.bin, `compat-${track.label}`),
        systemSessionId: `compat-${track.label}-2`,
        workspace,
        runtimeSession: first as RuntimeSessionRef,
      })
      expect(second.type).toBe('dsh')
      expect(second.metadata?.transport).toBe('acp-v1')
      // closeSession 已销毁底层连接，这里必须是真正的 session/resume：
      // 驱动在 resume 失败时会静默回退为 newSession（新 id），因此 id 相等
      // 才证明会话日志跨客户端重启可恢复。
      expect(second.id).toBe(first.id)
      await driver.closeSession(second)
    })
  })
}

// 最小 smoke test：mock ctx 调用 apply，通过注册的 HTTP handler 打 RPC 断言关键行为。
// 运行：node test/smoke.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke-'))
process.env.DSH_HOME = home
const stateFile = path.join(home, 'dsh-virtual-router', 'state.json')

const now = Date.now()

// 预置用量数据：一个最近、一个 40 天前，验证时间筛选
const dayKeyOf = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
const oldAt = now - 40 * 86400000
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(stateFile, JSON.stringify({
  seqChain: ['mock/m1'],
  usage: [
    ['mock/recent', {
      totals: { attempts: 2, ok: 2, fail: 0, inputTokens: 1000, outputTokens: 500 },
      daily: { [dayKeyOf(now)]: { attempts: 2, ok: 2, fail: 0, inputTokens: 1000, outputTokens: 500 } },
      lastAt: now,
    }],
    ['mock/old', {
      totals: { attempts: 1, ok: 0, fail: 1, inputTokens: 9999, outputTokens: 9999 },
      daily: { [dayKeyOf(oldAt)]: { attempts: 1, ok: 0, fail: 1, inputTokens: 9999, outputTokens: 9999 } },
      lastAt: oldAt,
    }],
  ],
  cooling: [['mock/m2', now + 300000]],
}))

const mod = await import('../dist/index.js')

let adapter = null
const handlers = []
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }],
    stream: async function* () {
      yield { type: 'text-delta', text: 'hi' }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } }
      yield { type: 'finish', reason: { kind: 'done' } }
    },
  },
  webServer: { register: (r) => handlers.push(r) },
}
mod.apply(ctx, {})

function rpc(endpoint, payload, headers) {
  return new Promise((resolve) => {
    const h = handlers.find((x) => x.path === '/virtual-router')
    const req = new http.IncomingMessage(null)
    req.method = 'POST'
    req.url = '/virtual-router/' + endpoint
    req.headers = headers || { 'content-type': 'application/json' }
    const res = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code },
      end(body) { resolve({ status: this.statusCode, data: body ? JSON.parse(body) : null }) },
    }
    req.push(JSON.stringify(payload ?? null)); req.push(null)
    h.handler(req, res)
  })
}

let pass = 0, failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

// 先消费一次虚拟路由 stream，让 mock/m1 产生新结构用量记录
for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {}

// ── 用量：默认 30 天、时间筛选、旧数据迁移 ──
const u30 = await rpc('getUsage', null)
check('getUsage 默认 30 天', u30.data.ok && u30.data.value.range.days === 30)
const names30 = u30.data.value.rows.map((r) => r.model)
check('30 天内含 recent/m1、不含 40 天前的 old', names30.includes('mock/recent') && names30.includes('mock/m1') && !names30.includes('mock/old'))
check('totals 含 ok/fail', u30.data.value.totals.ok === 3 && u30.data.value.totals.fail === 0)

const uAll = await rpc('getUsage', { days: 'all' })
check("days='all' 包含 old", uAll.data.value.rows.some((r) => r.model === 'mock/old'))

// ── 冷却池：旧格式兼容 + reason ──
const st = await rpc('getState', null)
const m2 = st.data.value.cooling.find((c) => c.modelId === 'mock/m2')
check('旧格式 cooling 兼容（reason 为 null）', m2 && m2.reason === null && m2.coolUntil > Date.now())

// ── 安全：非 JSON 被拒 ──
const badCt = await rpc('getState', null, { 'content-type': 'text/plain' })
check('非 application/json 被拒 405', badCt.status === 405 && !badCt.data.ok)

// ── 不允许清零 ──
const rs = await rpc('resetUsage', null)
check('resetUsage 已删除（unknown-endpoint）', !rs.data.ok && rs.data.error.code === 'unknown-endpoint')

// ── setConfig 参数校验 ──
await rpc('setConfig', { cooldownMs: -5, maxTry: 0 })
const st2 = await rpc('getState', null)
check('非法参数被拒绝（cooldownMs 保持 600000）', st2.data.value.runtimeConfig.cooldownMs === 600000)
await rpc('setConfig', { cooldownMs: 120000, maxTry: 2 })
const st3 = await rpc('getState', null)
check('合法参数生效', st3.data.value.runtimeConfig.cooldownMs === 120000 && st3.data.value.runtimeConfig.maxTry === 2)

// ── 手动模型增删 ──
await rpc('addExtraModel', { fullId: 'ext/foo' })
await rpc('addExtraModel', { fullId: 'badformat' }) // 无斜杠，应被拒
const st4 = await rpc('getState', null)
check('addExtraModel 合法项生效、非法格式被拒', st4.data.value.runtimeConfig.extraModels.includes('ext/foo') && !st4.data.value.runtimeConfig.extraModels.includes('badformat'))
await rpc('removeExtraModel', { fullId: 'ext/foo' })
const st5 = await rpc('getState', null)
check('removeExtraModel 生效', !st5.data.value.runtimeConfig.extraModels.includes('ext/foo'))

console.log(`\n阶段1: ${pass} passed, ${failCount} failed`)
process.exitCode = failCount ? 1 : 0

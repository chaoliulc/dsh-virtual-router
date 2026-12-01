// smoke test 阶段17：健壮性与安全
// - 状态文件损坏时插件仍可用（降级到默认值）
// - 状态写入是原子的（不产生损坏的 JSON）
// - 过期冷却条目会被清理（内存与状态文件不膨胀）
// - 不再自建 HTTP 路由：来源/体积/方法校验交给宿主 Connection RPC（authority: loopback）
// 运行：node test/smoke17.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHostCtx } from './helpers.mjs'

const mod = await import('../dist/index.js')

let pass = 0
let failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

/**
 * 挂载插件，返回 adapter 与 rpc 调用器。
 * 注意：同一进程内多次 apply 会共享模块状态，测试间需显式 dispose 前一个实例，
 * 否则防抖定时器会用旧 state 覆盖新文件。
 */
async function mount(stateContent, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke17-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  if (stateContent !== null) {
    fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), stateContent)
  }
  const warnings = []
  const disposers = []
  let adapter = null
  const host = createHostCtx({
    logger: { info() {}, warn: (m) => warnings.push(String(m)), error() {} },
    // 记录 effect 的 dispose 回调，便于测试结束前清理（模拟真实 fiber 卸载）
    effect: (fn) => {
      const maybeDispose = fn()
      if (typeof maybeDispose === 'function') disposers.push(maybeDispose)
      return maybeDispose
    },
    llm: {
      registerAdapter(_i, a) { adapter = a },
      listProviders: () => ['p'],
      listModels: async () => (opts.models ?? [{ id: 'm1' }, { id: 'm2' }]),
      resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m }),
      stream: opts.stream ?? (async function* () {
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }),
    },
  })
  mod.apply(host.ctx, opts.config ?? {})
  await new Promise((r) => setTimeout(r, 100))

  /** 卸载：触发 dispose，flush 并清理定时器，避免污染下一个用例 */
  const dispose = async () => {
    for (const d of disposers.reverse()) {
      try { await d() } catch { /* ignore */ }
    }
  }
  return { adapter, rpc: host.rpc, home, warnings, stateFile: path.join(home, 'dsh-virtual-router', 'state.json'), dispose }
}

const drain = async (s) => { const o = []; for await (const c of s) o.push(c); return o }

// ── 1. 状态文件损坏仍可用 ──
{
  const corruptCases = [
    ['非法 JSON', '{ bad json'],
    ['空文件', ''],
    ['类型错误', '"string"'],
    ['字段类型错', JSON.stringify({ seqChain: 'x', cooling: 'y' })],
  ]
  let allOk = true
  for (const [label, content] of corruptCases) {
    const { adapter, dispose } = await mount(content)
    try {
      const chunks = await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
      const ok = chunks.some((c) => c.type === 'text-delta')
      if (!ok) { allOk = false; console.log(`       ${label}: 无输出`) }
    } catch (e) {
      allOk = false
      console.log(`       ${label}: ${e.message.slice(0, 50)}`)
    }
    await dispose()
  }
  check('状态文件损坏时插件仍可正常调用', allOk)
}

// ── 2. 写入原子性：不产生残缺 JSON，且不留 .tmp ──
{
  const { rpc, stateFile, dispose } = await mount(JSON.stringify({ seqChain: ['p/m1'] }))
  await rpc('setConfig', { cooldownMs: 120000 })
  await new Promise((r) => setTimeout(r, 150))
  let parsed = null
  try { parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { /* ignore */ }
  check('写入后状态文件是合法 JSON', parsed !== null)
  check('写入值已生效', parsed !== null && parsed.cooldownMs === 120000)
  const dir = path.dirname(stateFile)
  const tmpFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))
  check('无残留 .tmp 临时文件', tmpFiles.length === 0)
  await dispose()
}

// ── 3. 过期冷却条目被清理 ──
{
  const past = Date.now() - 60_000
  const future = Date.now() + 600_000
  const state = JSON.stringify({
    seqChain: ['p/m1'],
    cooling: [
      ['p/expired', { until: past, reason: { kind: 'throttle', code: 'RATE_LIMIT', msg: 'x', at: past } }],
      ['p/active', { until: future, reason: { kind: 'bench', code: 'QUOTA', msg: 'y', at: Date.now() } }],
    ],
    coolReason: [
      ['p/expired', { kind: 'throttle', code: 'RATE_LIMIT', msg: 'x', at: past }],
      ['p/active', { kind: 'bench', code: 'QUOTA', msg: 'y', at: Date.now() }],
    ],
  })
  const { rpc, stateFile, dispose } = await mount(state)

  // 加载后 getState 就已过滤掉过期条目
  const before = await rpc('getState', null)
  check('getState 只展示仍在冷却的模型',
    before.value.cooling.length === 1 && before.value.cooling[0].modelId === 'p/active')

  // 触发落盘（内部 pruneExpiredCooling）
  await rpc('setConfig', { maxTry: 4 })
  await new Promise((r) => setTimeout(r, 150))
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const ids = (saved.cooling || []).map((e) => e[0])
  check('过期冷却条目已从状态文件移除', !ids.includes('p/expired'))
  check('未过期的冷却条目保留', ids.includes('p/active'))
  check('过期条目的 coolReason 一并清理',
    !(saved.coolReason || []).map((e) => e[0]).includes('p/expired'))
  await dispose()
}

// ── 4. 安全：通过 Connection RPC 通道承载（来源校验交给宿主 authority: loopback）──
{
  const { rpc, dispose } = await mount(JSON.stringify({ seqChain: ['p/m1'] }))
  // 通道注册语义：connection.rpc.handle(channel, handler, {authority:'loopback'})
  // 跨站/外部 Origin/超大 body 由宿主 Connection 服务守卫，不再由插件自建 HTTP 中间层。
  const st = await rpc('getState', null)
  check('RPC 通道可用（getState 正常返回）', st.ok && Array.isArray(st.value?.cooling))
  check('RPC 信封包含 ok 字段（浏览器端按 ok/error 解包）', Object.prototype.hasOwnProperty.call(st, 'ok'))
  await dispose()
}

console.log(`\n阶段17: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

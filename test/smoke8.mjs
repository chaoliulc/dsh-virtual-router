// smoke test 阶段8：本轮修复验证
// - contentProduced 后抛错仍记录失败并冷却
// - config.enabled=false 不注册
// - 禁用/删除当前模型时清空 current
// 运行：node test/smoke8.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

function makeHome(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-' + tag + '-'))
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  return home
}

function rpcOf(handlers) {
  return function rpc(endpoint, payload) {
    return new Promise((resolve) => {
      const h = handlers.find((x) => x.path === '/virtual-router')
      const req = new http.IncomingMessage(null)
      req.method = 'POST'; req.url = '/virtual-router/' + endpoint
      req.headers = { 'content-type': 'application/json' }
      const res = { writeHead() {}, end(body) { resolve(JSON.parse(body)) } }
      req.push(JSON.stringify(payload ?? null)); req.push(null)
      h.handler(req, res)
    })
  }
}

let pass = 0, failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

const mod = await import('../dist/index.js')

// ── 1. config.enabled=false 不注册任何能力 ──
{
  const home = makeHome('disabled')
  process.env.DSH_HOME = home
  const handlers = []
  let registered = false
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: { registerAdapter() { registered = true }, listProviders: () => [], listModels: async () => [], stream: async function* () {} },
    webServer: { register: (r) => handlers.push(r) },
  }, { enabled: false })
  check('config.enabled=false 时不注册适配器', registered === false)
  check('config.enabled=false 时不注册 HTTP 路由', handlers.length === 0)
}

// ── 2. contentProduced 之后抛错，仍应记录 fail 并冷却 ──
{
  const home = makeHome('aftercontent')
  process.env.DSH_HOME = home
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({ seqChain: ['mock/m1'] }))

  const handlers = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'm1' }],
      stream: async function* () {
        // 先产出内容，再抛错（模拟流中断）
        yield { type: 'text-delta', text: 'partial' }
        const err = new Error('provider error')
        err.code = 'PROVIDER_ERROR'
        throw err
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})

  const rpc = rpcOf(handlers)
  let threw = false
  try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} }
  catch (_) { threw = true }
  check('产出内容后抛错仍向上抛出', threw === true)

  const st = await rpc('getState', null)
  const cooling = st.value.cooling.find((c) => c.modelId === 'mock/m1')
  check('产出内容后抛错 → 模型进入冷却池', !!cooling)
  check('产出内容后抛错 → 原因为 throttle', cooling && cooling.reason && cooling.reason.kind === 'throttle')

  const u = await rpc('getUsage', { days: 'all' })
  const row = (u.value.rows || []).find((r) => r.model === 'mock/m1')
  check('产出内容后抛错 → 计入了 fail 次数', row && row.fail === 1)
}

// ── 3. 禁用 / 删除当前模型时清空 current ──
{
  const home = makeHome('cur')
  process.env.DSH_HOME = home
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({
    seqChain: ['mock/m1'],
    current: { model: 'mock/m1', at: Date.now() },
    extraModels: ['ext/x'],
  }))

  const handlers = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'm1' }],
      stream: async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'done' } }
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})

  const rpc = rpcOf(handlers)
  const before = await rpc('getUsage', { days: 'all' })
  check('初始 current 为 mock/m1', before.value.current && before.value.current.model === 'mock/m1')

  // 禁用 m1 → current 应被清空
  await rpc('toggleModel', { modelId: 'mock/m1' })
  const afterDisable = await rpc('getUsage', { days: 'all' })
  check('禁用当前模型后 current 被清空', afterDisable.value.current === null)

  // 恢复启用，再设为 current（跑一次成功调用）
  await rpc('toggleModel', { modelId: 'mock/m1' })
  for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {}
  const afterRun = await rpc('getUsage', { days: 'all' })
  check('成功调用后 current 重新设置', afterRun.value.current && afterRun.value.current.model === 'mock/m1')

  // 删除手动模型时，若其为 current 也应清空（这里用 ext/x 验证 extra 与 current 独立场景）
  await rpc('removeExtraModel', { fullId: 'ext/x' })
  const afterRemove = await rpc('getState', null)
  check('删除 extra 模型后 extraModels 不含 ext/x', !afterRemove.value.runtimeConfig.extraModels.includes('ext/x'))
}

console.log(`\n阶段8: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

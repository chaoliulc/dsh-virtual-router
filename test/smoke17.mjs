// smoke test 阶段17：健壮性与安全
// - 状态文件损坏时插件仍可用（降级到默认值）
// - 状态写入是原子的（不产生损坏的 JSON）
// - 过期冷却条目会被清理（内存与状态文件不膨胀）
// - HTTP 路由拒绝跨站请求（CSRF 防护）
// 运行：node test/smoke17.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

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
  const handlers = []
  const warnings = []
  const disposers = []
  let adapter = null
  mod.apply({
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
    webServer: { register: (r) => handlers.push(r) },
  }, opts.config ?? {})
  await new Promise((r) => setTimeout(r, 100))

  const h = handlers.find((x) => x.path === '/virtual-router')
  const rpc = (endpoint, payload, headers) => new Promise((res) => {
    const req = new http.IncomingMessage(null)
    req.method = 'POST'
    req.url = '/virtual-router/' + endpoint
    req.headers = headers || { 'content-type': 'application/json' }
    const rs = { statusCode: 200, writeHead(c) { this.statusCode = c }, end(b) { res({ status: this.statusCode, data: b ? JSON.parse(b) : null }) } }
    req.push(JSON.stringify(payload ?? null)); req.push(null)
    h.handler(req, rs)
  })
  /** 卸载：触发 dispose，flush 并清理定时器，避免污染下一个用例 */
  const dispose = async () => {
    for (const d of disposers.reverse()) {
      try { await d() } catch { /* ignore */ }
    }
  }
  return { adapter, rpc, home, warnings, stateFile: path.join(home, 'dsh-virtual-router', 'state.json'), dispose }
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
    before.data.value.cooling.length === 1 && before.data.value.cooling[0].modelId === 'p/active')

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

// ── 4. CSRF：跨站请求被拒 ──
{
  const { rpc, dispose } = await mount(JSON.stringify({ seqChain: ['p/m1'] }))
  const crossSite = await rpc('setConfig', { maxTry: 9 }, {
    'content-type': 'application/json',
    'sec-fetch-site': 'cross-site',
  })
  check('Sec-Fetch-Site: cross-site 被拒绝', crossSite.status === 403 && !crossSite.data.ok)

  const badOrigin = await rpc('setConfig', { maxTry: 9 }, {
    'content-type': 'application/json',
    origin: 'https://evil.example.com',
  })
  check('外部 Origin 被拒绝', badOrigin.status === 403 && !badOrigin.data.ok)

  const sameOrigin = await rpc('setConfig', { maxTry: 5 }, {
    'content-type': 'application/json',
    origin: 'http://127.0.0.1:3080',
    'sec-fetch-site': 'same-origin',
  })
  check('本机 Origin 放行', sameOrigin.status === 200 && sameOrigin.data.ok)

  const noHeaders = await rpc('getState', null)
  check('无 Origin 的客户端（如 CLI/curl）放行', noHeaders.status === 200 && noHeaders.data.ok)
  await dispose()
}

console.log(`\n阶段17: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

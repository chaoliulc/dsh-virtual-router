// smoke test 阶段7：状态保存/加载往返 + dispose flush
// 运行：node test/smoke7.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke7-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({ seqChain: ['mock/m1'] }))

const mod = await import('../dist/index.js')

// 记录 effect 的 dispose 回调，用于模拟插件卸载
const disposers = []
const handlers = []
let adapter = null
mod.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => {
    const maybeDispose = fn()
    if (typeof maybeDispose === 'function') disposers.push(maybeDispose)
    return maybeDispose
  },
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }],
    stream: async function* () {
      yield { type: 'text-delta', text: 'hi' }
      yield { type: 'usage', usage: { inputTokens: 42, outputTokens: 21 } }
      yield { type: 'finish', reason: { kind: 'done' } }
    },
  },
  webServer: { register: (r) => handlers.push(r) },
}, {})

function rpc(endpoint, payload) {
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

let pass = 0, failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

const stateFile = path.join(home, 'dsh-virtual-router', 'state.json')

// 1) 消费一次 stream，用量进入内存（此时只是 saveState 防抖，未落盘）
for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {}

// 2) 模拟插件卸载：触发所有 dispose 回调，应立即 flush
check('注册了 dispose 回调', disposers.length > 0)
for (const d of disposers) { try { d() } catch (_) {} }

// 3) 校验落盘
const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const usageEntry = (saved.usage || []).find((e) => Array.isArray(e) && e[0] === 'mock/m1')
check('dispose 后状态已 flush 落盘（含 mock/m1）', !!usageEntry)
check('落盘的用量数据正确（in=42, out=21）',
  usageEntry && usageEntry[1] && usageEntry[1].totals &&
  usageEntry[1].totals.inputTokens === 42 && usageEntry[1].totals.outputTokens === 21)

// 4) 再加载一次，验证往返一致
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke7b-'))
process.env.DSH_HOME = home2
fs.mkdirSync(path.join(home2, 'dsh-virtual-router'), { recursive: true })
fs.copyFileSync(stateFile, path.join(home2, 'dsh-virtual-router', 'state.json'))
const mod2 = await import('../dist/index.js')
const handlers2 = []
mod2.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter() {},
    listProviders: () => [],
    listModels: async () => [],
    stream: async function* () {},
  },
  webServer: { register: (r) => handlers2.push(r) },
}, {})
function rpc2(endpoint, payload) {
  return new Promise((resolve) => {
    const h = handlers2.find((x) => x.path === '/virtual-router')
    const req = new http.IncomingMessage(null)
    req.method = 'POST'; req.url = '/virtual-router/' + endpoint
    req.headers = { 'content-type': 'application/json' }
    const res = { writeHead() {}, end(body) { resolve(JSON.parse(body)) } }
    req.push(JSON.stringify(payload ?? null)); req.push(null)
    h.handler(req, res)
  })
}
const u2 = await rpc2('getUsage', { days: 'all' })
const row = (u2.value.rows || []).find((r) => r.model === 'mock/m1')
check('重新加载后用量往返一致（in=42, out=21）',
  row && row.inputTokens === 42 && row.outputTokens === 21)
check('重新加载后成功计数一致（ok=1）', row && row.ok === 1)

console.log(`\n阶段7: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

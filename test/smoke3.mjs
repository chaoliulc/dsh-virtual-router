// smoke test 阶段3：updateChain / toggleModel / 策略切换 / 可用性策略排序
// 运行：node test/smoke3.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke3-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({}))

const mod = await import('../dist/index.js')
let adapter = null
const handlers = []
mod.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
    stream: async function* (opts) {
      yield { type: 'text-delta', text: 'ok' }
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

// updateChain 设置链路
await rpc('updateChain', { chain: ['mock/m3', 'mock/m1', 'mock/m2'] })
const st1 = await rpc('getState', null)
check('updateChain 生效（顺序保留）', JSON.stringify(st1.value.runtimeConfig.seqChain) === JSON.stringify(['mock/m3', 'mock/m1', 'mock/m2']))

// toggleModel 禁用 m1，链路应排除它
await rpc('toggleModel', { modelId: 'mock/m1' })
const st2 = await rpc('getState', null)
check('toggleModel 禁用 m1', st2.value.runtimeConfig.disabledModels.includes('mock/m1'))
check('getState pool 扫描到了 mock 模型', Array.isArray(st2.value.pool) && st2.value.pool.length > 0)

// 策略切换到 availability
await rpc('setConfig', { strategy: 'availability' })
const st3 = await rpc('getState', null)
check('策略切换为 availability', st3.value.runtimeConfig.strategy === 'availability')

// 策略切换回 seq
await rpc('setConfig', { strategy: 'seq' })
const st4 = await rpc('getState', null)
check('策略切换回 seq', st4.value.runtimeConfig.strategy === 'seq')

// toggleModel 再次启用 m1
await rpc('toggleModel', { modelId: 'mock/m1' })
const st5 = await rpc('getState', null)
check('toggleModel 重新启用 m1', !st5.value.runtimeConfig.disabledModels.includes('mock/m1'))

console.log(`\n阶段3: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

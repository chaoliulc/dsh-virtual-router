// smoke test 阶段5：provider error 视为限流 + 连续 transient 自动熔断
// 运行：node test/smoke5.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke5-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({ seqChain: ['mock/m1'] }))

const mod = await import('../dist/index.js')
let adapter = null
const handlers = []
let failMode = 'provider-error' // 'provider-error' | 'transient'
mod.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }],
    stream: async function* () {
      if (failMode === 'provider-error') {
        const err = new Error('provider error')
        err.code = 'PROVIDER_ERROR'
        throw err
      }
      const err = new Error('temporary server hiccup')
      err.code = 'SERVER'
      throw err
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

// —— 场景1：provider error 应直接进冷却池（throttle 短冷却）——
failMode = 'provider-error'
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
let st = await rpc('getState', null)
const m1coold = st.value.cooling.find((c) => c.modelId === 'mock/m1')
check('provider error → m1 进入冷却池', !!m1coold)
check('provider error → reason.kind=throttle', m1coold && m1coold.reason && m1coold.reason.kind === 'throttle')
check('provider error → reason.code=PROVIDER_ERROR', m1coold && m1coold.reason && m1coold.reason.code === 'PROVIDER_ERROR')

await rpc('resetCool', null)

// —— 场景2：连续 3 次 transient（SERVER）自动熔断 ——
failMode = 'transient'
for (let i = 0; i < 3; i++) {
  try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
}
st = await rpc('getState', null)
const m1cool2 = st.value.cooling.find((c) => c.modelId === 'mock/m1')
check('连续 3 次 transient → m1 熔断进冷却池', !!m1cool2)
check('熔断 reason.kind=throttle', m1cool2 && m1cool2.reason && m1cool2.reason.kind === 'throttle')
check('熔断 reason 带熔断说明', m1cool2 && /熔断/.test(m1cool2.reason.msg || ''))

await rpc('resetCool', null)
st = await rpc('getState', null)
check('resetCool 后冷却池为空', st.value.cooling.length === 0)

console.log(`\n阶段5: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)
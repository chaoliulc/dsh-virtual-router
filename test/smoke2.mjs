// smoke test 阶段2：maxTry 生效 + 全部冷却时不再尝试冷却中的模型
// 运行：node test/smoke2.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke2-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({ seqChain: ['mock/m1', 'mock/m3'] }))

const mod = await import('../dist/index.js')
let adapter = null
const handlers = []
const triedModels = []
mod.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }, { id: 'm3' }],
    stream: async function* (opts) {
      triedModels.push(opts.model)
      const err = new Error('quota exceeded')
      err.code = 'QUOTA'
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

// maxTry=1：两个候选都会失败，但只应尝试 1 个
await rpc('setConfig', { maxTry: 1 })
triedModels.length = 0
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
check('maxTry=1 时只尝试 1 个模型', triedModels.length === 1)

// 恢复 maxTry=3，先解冻，再跑一次让两个模型都进冷却
await rpc('setConfig', { maxTry: 3 })
await rpc('resetCool', null)
triedModels.length = 0
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
check('maxTry=3 时尝试了 2 个模型', triedModels.length === 2)
const st = await rpc('getState', null)
check('冷却池非空且带原因 code=QUOTA', st.value.cooling.length > 0 && st.value.cooling.every((c) => c.reason && c.reason.code === 'QUOTA'))

// 全部冷却：应直接报错，且不再尝试任何模型
triedModels.length = 0
let errMsg = ''
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} }
catch (e) { errMsg = String(e && e.message || e) }
check('全部冷却时抛出明确错误', /冷却中/.test(errMsg))
check('全部冷却时不再尝试任何模型', triedModels.length === 0)

// 一键解冻后恢复可尝试
await rpc('resetCool', null)
triedModels.length = 0
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
check('解冻后恢复尝试', triedModels.length === 2)

console.log(`\n阶段2: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

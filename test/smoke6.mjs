// smoke test 阶段6：账号级不可用（所有账号不可用 + 预计恢复时间）→ 长冷却 + 冷却至恢复时刻
// 运行：node test/smoke6.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke6-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'), JSON.stringify({ seqChain: ['mock/m1'] }))

const mod = await import('../dist/index.js')
let adapter = null
const handlers = []
mod.apply({
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  llm: {
    registerAdapter(_ids, a) { adapter = a },
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm1' }],
    stream: async function* () {
      // 模拟 lobsterai 的账号级不可用错误：带预计恢复时间 (UTC+08:00)
      const err = new Error('模型 deepseek-flash 所有账号均不可用（账号暂时无法使用相关服务，预计于 2026-11-30 12:34:56 (UTC+08:00) 恢复）')
      err.code = 'ACCOUNT_UNAVAILABLE'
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

// —— 验证 parseRecoveryAt 解析 (UTC+08:00) 绝对时间 ——
// 2026-11-30 12:34:56 UTC+8 = 2026-11-30 04:34:56 UTC
const expectedUtc = Date.UTC(2026, 10, 30, 4, 34, 56)
const msg = '预计于 2026-11-30 12:34:56 (UTC+08:00) 恢复'
const parsed = mod.parseRecoveryAt ? mod.parseRecoveryAt(msg) : null
check('parseRecoveryAt 解析 UTC+8 时间正确', parsed === expectedUtc)
check('parseRecoveryAt 对无时间字符串返回 null', mod.parseRecoveryAt('未知错误') === null)
check('parseRecoveryAt 对空字符串返回 null', mod.parseRecoveryAt('') === null)

// —— 触发一次账号级不可用错误 ——
try { for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) {} } catch (_) {}
const st = await rpc('getState', null)
const c = st.value.cooling.find((x) => x.modelId === 'mock/m1')
check('账号级不可用 → 进入冷却池', !!c)
check('reason.kind=bench', c && c.reason && c.reason.kind === 'bench')
check('reason.recoveryAt 已设置', c && c.reason && typeof c.reason.recoveryAt === 'number')
check('coolUntil 冷却到恢复时刻（接近 recoveryAt）', c && Math.abs((c.coolUntil || 0) - (c.reason.recoveryAt || 0)) < 5000)

console.log(`\n阶段6: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)
// smoke test 阶段14：死模型冷却开关 + maxTry 可配置
// - isDeadModelError 正确识别「模型不存在」类永久性错误
// - coolDeadModels 开启时自动冷却死模型，默认关闭
// - maxTry 可由用户设置，未设置时有默认值
// 运行：node test/smoke14.mjs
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

// ── 1. isDeadModelError 判定 ──
{
  const yes = [
    ['HTTP_404', 'cline: model not found'],
    ['404', 'model not found'],
    ['MODEL_UNSUPPORTED', 'not supported'],
    ['UNKNOWN_MODEL', ''],
    ['', 'model not found'],
    ['', 'no such model: foo'],
    ['', '模型不存在'],
  ]
  const no = [
    ['HTTP_500', 'internal error'],
    ['QUOTA', '余额不足'],
    ['TRANSPORT', 'fetch failed'],
    ['RATE_LIMIT', 'too many requests'],
  ]
  check('isDeadModelError 识别模型不存在类错误', yes.every(([c, m]) => mod.isDeadModelError(c, m) === true))
  check('isDeadModelError 不误伤其它错误', no.every(([c, m]) => mod.isDeadModelError(c, m) === false))
}

/** 挂载插件并跑一次请求，返回 { tried, cooling, runtimeConfig } */
async function scenario({ state = {}, config = {}, models = ['relay/dead1', 'relay/dead2', 'relay/good'], failModels = ['relay/dead1', 'relay/dead2'] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke14-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: models, ...state }))

  const handlers = []
  const tried = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_i, a) { adapter = a },
      listProviders: () => ['relay'],
      listModels: async () => models.map((id) => ({ id: id.split('/')[1] })),
      resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m }),
      stream(opts) {
        const full = `${opts.provider}/${opts.model}`
        tried.push(full)
        return (async function* () {
          if (failModels.includes(full)) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_404', message: 'cline: model not found' } } }
            return
          }
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, config)
  await new Promise((r) => setTimeout(r, 80))

  const rpc = (ep, p) => new Promise((res) => {
    const h = handlers.find((x) => x.path === '/virtual-router')
    const req = new http.IncomingMessage(null)
    req.method = 'POST'; req.url = '/virtual-router/' + ep
    req.headers = { 'content-type': 'application/json' }
    const rs = { writeHead() {}, end(b) { res(JSON.parse(b)) } }
    req.push(JSON.stringify(p ?? null)); req.push(null); h.handler(req, rs)
  })

  // 允许失败：maxTry 较小或全部模型失败时会抛错，这属于预期行为
  try {
    for await (const _ of adapter.stream({ provider: 'virtual-router', model: 'auto' })) { /* drain */ }
  } catch (_) { /* expected */ }
  const st = await rpc('getState', null)
  return { tried, cooling: (st.value.cooling || []).map((c) => c.modelId), runtimeConfig: st.value.runtimeConfig, rpc }
}

// ── 2. 默认不冷却死模型 ──
{
  const r = await scenario({})
  check('默认：死模型不进冷却池', r.cooling.length === 0)
  check('默认：仍然换到下一个模型并成功', r.tried.join(',') === 'relay/dead1,relay/dead2,relay/good')
}

// ── 3. 开启后自动冷却死模型 ──
{
  const r = await scenario({ config: { coolDeadModels: true } })
  check('开启：两个死模型都进冷却池',
    r.cooling.includes('relay/dead1') && r.cooling.includes('relay/dead2'))
  check('开启：好模型不进冷却池', !r.cooling.includes('relay/good'))
  check('开启：本次请求仍成功（换到 good）', r.tried.includes('relay/good'))
}

// ── 4. 状态文件优先于配置 ──
{
  const r = await scenario({ state: { coolDeadModels: false }, config: { coolDeadModels: true } })
  check('状态文件 false 覆盖配置 true（不冷却）', r.cooling.length === 0)
}

// ── 5. 面板可读写 coolDeadModels ──
{
  const r = await scenario({})
  check('getState 暴露 coolDeadModels', typeof r.runtimeConfig.coolDeadModels === 'boolean')
  const after = await r.rpc('setConfig', { coolDeadModels: true })
  check('setConfig 可开启 coolDeadModels', after.value.runtimeConfig.coolDeadModels === true)
  const after2 = await r.rpc('setConfig', { coolDeadModels: false })
  check('setConfig 可关闭 coolDeadModels', after2.value.runtimeConfig.coolDeadModels === false)
}

// ── 6. maxTry 可配置，且有默认值 ──
{
  const r0 = await scenario({})
  check('未设置时 maxTry 有默认值（>=1）', Number.isInteger(r0.runtimeConfig.maxTry) && r0.runtimeConfig.maxTry >= 1)

  const r1 = await scenario({ state: { maxTry: 1 } })
  check('maxTry=1 时只尝试 1 个模型', r1.tried.length === 1)

  const r2 = await scenario({ state: { maxTry: 2 } })
  check('maxTry=2 时最多尝试 2 个', r2.tried.length === 2)

  const r3 = await scenario({})
  const set = await r3.rpc('setConfig', { maxTry: 5 })
  check('setConfig 可设置 maxTry', set.value.runtimeConfig.maxTry === 5)
  const bad = await r3.rpc('setConfig', { maxTry: 0 })
  check('非法 maxTry 被拒（保持 5）', bad.value.runtimeConfig.maxTry === 5)
  const bad2 = await r3.rpc('setConfig', { maxTry: 999 })
  check('超上限 maxTry 被拒（保持 5）', bad2.value.runtimeConfig.maxTry === 5)
}

console.log(`\n阶段14: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

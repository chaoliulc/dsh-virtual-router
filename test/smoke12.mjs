// smoke test 阶段12：真实上游错误消息的识别
// 覆盖「免费额度窗口耗尽 + 明确恢复时间」这类消息（OpenCode 风格）：
// - 无论上游给什么 code，都必须判为 bench（长冷却），不能当 transient 反复撞
// - ISO 8601 的时区偏移必须生效（+08:00 不能当成 UTC）
// - 冷却必须精确到消息给出的恢复时刻
// 运行：node test/smoke12.mjs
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

const OPENCODE_MSG_TEMPLATE = "the OpenCode free quota window is open on this egress: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go — retry after {RECOVERY}, or switch the lane's exit proxy; Kilo and extension channels are unaffected"

// 端到端测试用「未来时刻」，避免硬编码日期过期后断言失效（CI 长期稳定性）
const FUTURE_RECOVERY = new Date(Date.now() + 2 * 3600 * 1000).toISOString()
const OPENCODE_MSG = OPENCODE_MSG_TEMPLATE.replace('{RECOVERY}', FUTURE_RECOVERY)

// ── 1. 分类：无论哪种 code 都应判 bench ──
{
  const codes = ['', 'HTTP_429', '429', 'QUOTA', 'RATE_LIMIT', 'SERVER', 'PROVIDER_ERROR', 'UNKNOWN']
  const results = codes.map((c) => [c, mod.classifyFailure(c, OPENCODE_MSG)])
  const allBench = results.every(([, k]) => k === 'bench')
  check('OpenCode 额度耗尽消息：所有 code 都判 bench', allBench)
  if (!allBench) {
    for (const [c, k] of results) if (k !== 'bench') console.log(`       code=${c || '(空)'} → ${k}`)
  }
}

// ── 2. 不应误伤：真正的瞬时抖动仍为 transient ──
{
  check('纯网络错误（无恢复时间）仍为 transient',
    mod.classifyFailure('TRANSPORT', 'socket hang up') === 'transient')
  check('普通 5xx（无恢复时间）仍为 transient',
    mod.classifyFailure('SERVER', 'internal server error') === 'transient')
  check('短时限流（无绝对时间）仍为 throttle',
    mod.classifyFailure('RATE_LIMIT', 'too many requests') === 'throttle')
}

// ── 3. ISO 8601 时区偏移必须生效 ──
{
  const z = mod.parseRecoveryAt('retry after 2026-11-30T00:00:00.499Z')
  check('ISO + Z 解析正确', z === Date.parse('2026-11-30T00:00:00.499Z'))

  const plus8 = mod.parseRecoveryAt('retry at 2026-11-30T08:00:00.499+08:00')
  check('ISO + 08:00 偏移生效（等价于 00:00Z）', plus8 === Date.parse('2026-11-30T00:00:00.499Z'))

  const minus5 = mod.parseRecoveryAt('retry at 2026-11-29T19:00:00-05:00')
  check('ISO - 05:00 偏移生效（等价于 00:00Z）', minus5 === Date.parse('2026-11-30T00:00:00Z'))

  const brac = mod.parseRecoveryAt('预计于 2026-11-30 12:34:56 (UTC+08:00) 恢复')
  check('括号式 UTC+8 仍解析正确', brac === Date.parse('2026-11-30T04:34:56Z'))

  check('无法解析时返回 null', mod.parseRecoveryAt('no time here') === null)
}

// ── 4. 端到端：冷却到恢复时刻 + 后续请求跳过 ──
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke12-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['opencode/big-pickle', 'kilo/other'] }))

  const handlers = []
  const tried = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_i, a) { adapter = a },
      listProviders: () => ['opencode', 'kilo'],
      listModels: async (p) => (p === 'opencode' ? [{ id: 'big-pickle' }] : [{ id: 'other' }]),
      resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m }),
      stream(opts) {
        tried.push(`${opts.provider}/${opts.model}`)
        if (opts.provider === 'opencode') {
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_429', message: OPENCODE_MSG, status: 429 } } }
          })()
        }
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok from kilo' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})
  await new Promise((r) => setTimeout(r, 80))

  const rpc = (ep, p) => new Promise((res) => {
    const h = handlers.find((x) => x.path === '/virtual-router')
    const req = new http.IncomingMessage(null)
    req.method = 'POST'; req.url = '/virtual-router/' + ep
    req.headers = { 'content-type': 'application/json' }
    const rs = { writeHead() {}, end(b) { res(JSON.parse(b)) } }
    req.push(JSON.stringify(p ?? null)); req.push(null); h.handler(req, rs)
  })
  const drain = async (s) => { const o = []; for await (const c of s) o.push(c); return o }

  const r1 = await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
  check('首次请求：opencode 失败后自动切到 kilo', tried.join(',') === 'opencode/big-pickle,kilo/other')
  check('首次请求：成功拿到内容', r1.some((c) => c.type === 'text-delta'))

  const st = await rpc('getState', null)
  const cool = (st.value.cooling || []).find((c) => c.modelId === 'opencode/big-pickle')
  check('OpenCode 模型进入冷却池', !!cool)
  check('冷却原因为 bench', cool && cool.reason && cool.reason.kind === 'bench')
  check('冷却精确到消息给出的恢复时刻',
    cool && Math.abs(cool.coolUntil - Date.parse(FUTURE_RECOVERY)) < 1000)

  tried.length = 0
  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
  check('后续请求不再撞已冷却的 opencode', !tried.some((t) => t.startsWith('opencode/')))
  check('后续请求直接用 kilo', tried.join(',') === 'kilo/other')
}

console.log(`\n阶段12: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

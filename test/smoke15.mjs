// smoke test 阶段15：转发的每个 chunk 必须通过宿主的「无损 JSON」校验
// 宿主对每个 assistant stream chunk 调 snapshotJsonValue()，
// 值为 undefined 的键会让 JSON.stringify 丢弃该键 → 校验失败 →
// 抛 "Assistant stream chunk must be losslessly JSON-serializable"，
// 表现为「已经看到输出内容，最后整轮却消失了」。
// 运行：node test/smoke15.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mod = await import('../dist/index.js')

let pass = 0
let failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

/** 复刻宿主的无损 JSON 校验；优先用真实实现，否则用等价的最小实现。 */
let isLosslessJson
const DSH_UTIL = '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh-util-values/lib/index.js'
if (fs.existsSync(DSH_UTIL)) {
  const util = await import(DSH_UTIL)
  isLosslessJson = (v) => util.snapshotJsonValue(v) !== undefined
  console.log('  （校验器：宿主真实实现）')
} else {
  const walk = (v, seen) => {
    if (v === null) return true
    const t = typeof v
    if (t === 'boolean' || t === 'string') return true
    if (t === 'number') return Number.isFinite(v) && !Object.is(v, -0)
    if (t !== 'object') return false
    if (seen.has(v)) return false
    seen.add(v)
    const proto = Object.getPrototypeOf(v)
    if (Array.isArray(v)) {
      if (proto !== Array.prototype) return false
      if (Object.keys(v).length !== v.length) return false
      const ok = v.every((x) => walk(x, seen))
      seen.delete(v)
      return ok
    }
    if (proto !== Object.prototype && proto !== null) return false
    const ok = Object.values(v).every((x) => walk(x, seen))
    seen.delete(v)
    return ok
  }
  isLosslessJson = (v) => walk(v, new Set())
  console.log('  （校验器：等价实现）')
}

/** 挂载插件并收集所有被 yield 的 chunk */
async function collectChunks(streamImpl, state = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke15-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['relay/a', 'relay/b'], ...state }))

  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_i, a) { adapter = a },
      listProviders: () => ['relay'],
      listModels: async () => [{ id: 'a' }, { id: 'b' }],
      resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m }),
      stream: streamImpl,
    },
    webServer: { register: () => () => {} },
  }, {})
  await new Promise((r) => setTimeout(r, 80))

  const chunks = []
  try {
    for await (const c of adapter.stream({ provider: 'virtual-router', model: 'auto' })) chunks.push(c)
  } catch (_) { /* 允许抛错 */ }
  return chunks
}

// ── 1. 正常成功流 ──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  check('成功流：所有 chunk 通过无损 JSON 校验', chunks.every(isLosslessJson))
  check('成功流：chunk 数量正确', chunks.length === 3)
}

// ── 2. 上游 finish 带 replayState ──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { kind: 'x', version: 1 } } }
  })())
  check('带 replayState：所有 chunk 通过校验', chunks.every(isLosslessJson))
  const last = chunks[chunks.length - 1]
  check('带 replayState：该字段被真删除（不是 undefined 键）',
    last && !Object.prototype.hasOwnProperty.call(last, 'replayState'))
}

// ── 3. 已产出内容后报错（你遇到的场景）──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: '我已看到输出' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_500', message: 'boom' } } }
  })())
  check('产出后失败：所有 chunk 通过校验', chunks.every(isLosslessJson))
  check('产出后失败：确实产出了内容', chunks.some((c) => c.type === 'text-delta'))
  const fail = chunks.find((c) => c.type === 'finish')
  check('产出后失败：failure 无 undefined 键',
    fail && fail.reason && fail.reason.failure && !Object.prototype.hasOwnProperty.call(fail.reason.failure, 'status'))
  check('产出后失败：failure 带上了模型标识',
    fail && typeof fail.reason.failure.message === 'string' && fail.reason.failure.message.includes('relay/'))
}

// ── 4. 上游失败带 status ──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'x' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_429', message: 'rate', status: 429 } } }
  })())
  check('带 status：所有 chunk 通过校验', chunks.every(isLosslessJson))
  const fail = chunks.find((c) => c.type === 'finish')
  check('带 status：status 被保留', fail && fail.reason.failure.status === 429)
}

// ── 5. 上游 message 缺失 ──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'x' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR' } } }
  })())
  check('空 message：所有 chunk 通过校验', chunks.every(isLosslessJson))
}

// ── 6. 工具调用流（可选 name 缺失）──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'tool-call-delta', index: 0, id: 'call-1', argumentsDelta: '{"a":1}' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'foo', arguments: '{"a":1}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })())
  check('工具调用流：所有 chunk 通过校验', chunks.every(isLosslessJson))
}

// ── 7. abort 流 ──
{
  const chunks = await collectChunks(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'x' }
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }
  })())
  check('abort 流：所有 chunk 通过校验', chunks.every(isLosslessJson))
}

console.log(`\n阶段15: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

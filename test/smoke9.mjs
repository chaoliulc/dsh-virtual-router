// smoke test 阶段9：DSH 协议契约
// - finish{kind:'error'} 的结构化事实挂在 reason.failure 上（不是 reason.error）
// - block-start 不算「已产出内容」，上游开场即报错仍应降级
// - 失败码以 error.failure 携带，宿主才能识别 CONTEXT_WINDOW_EXCEEDED
// - round-robin 游标按原始候选表推进
// - usage 分片是累计快照，不能重复累加
// 运行：node test/smoke9.mjs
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

function makeHome(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dshvr-smoke9-${tag}-`))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  return home
}

function rpcOf(handlers) {
  return (endpoint, payload) => new Promise((resolve) => {
    const h = handlers.find((x) => x.path === '/virtual-router')
    const req = new http.IncomingMessage(null)
    req.method = 'POST'
    req.url = '/virtual-router/' + endpoint
    req.headers = { 'content-type': 'application/json' }
    const res = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code },
      end(body) { resolve({ status: this.statusCode, data: body ? JSON.parse(body) : null }) },
    }
    req.push(JSON.stringify(payload ?? null))
    req.push(null)
    h.handler(req, res)
  }).then((r) => r.data)
}

/** 一套 mock ctx：stream 行为由 streamImpl 决定 */
function mount(seqChain, streamImpl, extraState) {
  const home = makeHome('x')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain, ...extraState }))
  const handlers = []
  let adapter = null
  const tried = []
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => seqChain.map((id) => ({ id: id.split('/')[1] })),
      stream(opts) { tried.push(opts.model); return streamImpl(opts) },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})
  return { adapter, rpc: rpcOf(handlers), tried }
}

const drain = async (stream) => { for await (const _ of stream) { /* drain */ } }

// ── 1. finish{kind:'error', failure} 的 code 必须被正确读取 ──
{
  const { adapter, rpc } = mount(['mock/m1', 'mock/m2'], () => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: '余额不足，请充值', status: 402 } } }
  })())

  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }

  const st = await rpc('getState', null)
  const kinds = (st.value.cooling || []).map((c) => c.reason && c.reason.kind)
  const codes = (st.value.cooling || []).map((c) => c.reason && c.reason.code)
  check('finish.failure.code=QUOTA → 按 bench 长冷却（不是 throttle）', kinds.length > 0 && kinds.every((k) => k === 'bench'))
  check('finish.failure.code=QUOTA → 冷却原因记录真实 code', codes.every((c) => c === 'QUOTA'))
  check('finish.failure.message 保留上游原文（并附模型标识）',
    thrown !== null && thrown.message.includes('余额不足，请充值') && thrown.message.includes('mock/m1'))
  check('上游原文保留在 failure.rawMessage（供分类用）',
    thrown !== null && thrown.failure && thrown.failure.rawMessage === '余额不足，请充值')
  check('抛出的 error 带 failure 自有属性（宿主可归一化）',
    thrown !== null && !!thrown.failure && thrown.failure.code === 'QUOTA')
}

// ── 2. 未产出内容时，block-start 不应阻断降级 ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b', 'mock/c'], () => (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    const err = new Error('provider error')
    err.code = 'QUOTA'
    throw err
  })())
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (_) { /* expected */ }
  check('block-start 后报错仍降级（尝试全部候选）', tried.length === 3)
}

// ── 3. 已产出真实文本后不得换模型 ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b'], () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial answer' }
    const err = new Error('stream broke')
    err.code = 'TRANSPORT'
    throw err
  })())
  let thrown = false
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (_) { thrown = true }
  check('已产出文本后报错不换模型', tried.length === 1)
  check('已产出文本后报错向上抛出', thrown === true)
}

// ── 4. 空白文本不算产出（仍可降级） ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b'], () => (async function* () {
    yield { type: 'text-delta', index: 0, text: '   ' }
    const err = new Error('quota')
    err.code = 'QUOTA'
    throw err
  })())
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (_) { /* expected */ }
  check('仅空白文本 → 仍可降级', tried.length === 2)
}

// ── 5. no-failover 错误码必须透传给宿主（否则宿主无法做压缩恢复） ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b'], () => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: '上下文超过限制' } } }
  })())
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('CONTEXT_WINDOW_EXCEEDED 不降级', tried.length === 1)
  check('CONTEXT_WINDOW_EXCEEDED 抛出并保留 code', thrown !== null && thrown.code === 'CONTEXT_WINDOW_EXCEEDED')
  check('CONTEXT_WINDOW_EXCEEDED 带 failure 供宿主归一化',
    thrown !== null && !!thrown.failure && thrown.failure.code === 'CONTEXT_WINDOW_EXCEEDED')
}

// ── 6. round-robin 游标按原始候选表推进 ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b', 'mock/c'], () => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), { strategy: 'round-robin' })
  for (let i = 0; i < 6; i++) await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
  check('round-robin 6 次轮转均匀 a,b,c,a,b,c', tried.join(',') === 'a,b,c,a,b,c')
}

// ── 7. usage 分片是累计快照，不重复累加 ──
{
  const { adapter, rpc } = mount(['mock/a'], () => (async function* () {
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
  const u = await rpc('getUsage', { days: 'all' })
  const row = (u.value.rows || []).find((r) => r.model === 'mock/a')
  // 两次是同一个累计快照的演进：100/10 → 100/50，最终应为 100/50
  check('重复 usage 快照只计最终值（100/50）',
    !!row && row.inputTokens === 100 && row.outputTokens === 50)
}

// ── 8. 虚拟模型必须声明 context.contextWindow ──
{
  const { adapter } = mount(['mock/a'], () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  const info = await adapter.resolveModel('virtual-router', 'auto')
  check('resolveModel 返回 context.contextWindow（宿主压缩必需）',
    !!info.context && Number.isInteger(info.context.contextWindow) && info.context.contextWindow > 0)
  check('resolveModel 保留 inputModalities=text',
    Array.isArray(info.inputModalities) && info.inputModalities.includes('text'))
}

// ── 9. finish 的 replayState 不应跨 provider 透传 ──
{
  const { adapter } = mount(['mock/a'], () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { kind: 'foreign', version: 1 } } }
  })())
  let last = null
  for await (const c of adapter.stream({ provider: 'virtual-router', model: 'auto' })) last = c
  check('成功 finish 不透传上游 replayState', !!last && last.type === 'finish' && last.replayState === undefined)
}

// ── 10. reasoningEffort 必须翻译成目标模型词汇 ──
{
  // 上游只有 off/low/high（模拟 deepseek），虚拟模型声明了 7 档
  const seen = []
  const home = makeHome('effort')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['mock/a'] }))
  const handlers = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'a' }],
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: model,
        context: { contextWindow: 64000 },
        reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      }),
      stream(opts) {
        seen.push({ effort: opts.reasoningEffort, maxTokens: opts.maxTokens })
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})
  const rpc = rpcOf(handlers)
  await rpc('rescan', null)   // 填充能力缓存

  const info = await adapter.resolveModel('virtual-router', 'auto')
  const virtualIds = info.reasoning.efforts.map((e) => e.id)
  check('虚拟模型声明 7 档超集', virtualIds.join(',') === 'off,minimal,low,medium,high,xhigh,max')

  // 逐档下发，验证翻译结果落在上游自己的词汇内
  const cases = [
    ['off', 'off'],
    ['minimal', 'off'],
    ['low', 'low'],
    ['medium', 'low'],
    ['high', 'high'],
    ['xhigh', 'high'],
    ['max', 'high'],
  ]
  const got = []
  for (const [want] of cases) {
    await drain(adapter.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: want }))
    got.push(seen[seen.length - 1].effort)
  }
  check('虚拟档位全部翻译成上游词汇（不出现上游不认识的值）',
    got.every((e) => ['off', 'low', 'high'].includes(e)))
  check('档位翻译按强度就近映射', got.join(',') === cases.map(([, exp]) => exp).join(','))
}

// ── 11. maxTokens 必须透传给上游（不再被丢弃） ──
{
  const seen = []
  const home = makeHome('maxtok')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['mock/a'] }))
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'a' }],
      stream(opts) {
        seen.push(opts.maxTokens)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: () => () => {} },
  }, {})

  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto', maxTokens: 8192 }))
  check('maxTokens 透传给上游', seen[0] === 8192)

  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' }))
  check('未指定 maxTokens 时不凭空造值', seen[1] === undefined)
}

// ── 12. 目标模型不支持推理时丢弃 reasoningEffort，不让请求失败 ──
{
  const seen = []
  const home = makeHome('noeffort')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['mock/a'] }))
  const handlers = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'a' }],
      // 上游显式不支持推理（无 reasoning 字段）
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream(opts) {
        seen.push(opts.reasoningEffort)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: (r) => handlers.push(r) },
  }, {})
  await rpcOf(handlers)('rescan', null)

  let threw = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: 'high' })) }
  catch (e) { threw = e }
  check('上游不支持推理时不抛错', threw === null)
  check('上游不支持推理时 reasoningEffort 被丢弃', seen[0] === undefined)
}

// ── 13. 首次请求（扫描未完成）也要正确翻译档位，不能静默丢弃 ──
{
  const seen = []
  let resolveCalls = 0
  const home = makeHome('cold')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['mock/a'] }))
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      // listModels 故意延迟，模拟启动扫描还没完成
      listModels: async () => { await new Promise((r) => setTimeout(r, 300)); return [{ id: 'a' }] },
      resolveModelInfo: async (provider, model) => {
        resolveCalls += 1
        return {
          provider, id: model, name: model,
          reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] },
        }
      },
      stream(opts) {
        seen.push(opts.reasoningEffort)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: () => () => {} },
  }, {})
  // 不等扫描，立刻走宿主的 prepareCall → stream 路径
  const prepared = await adapter.prepareCall('virtual-router', 'auto')
  for await (const _ of prepared.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: 'high' })) { /* drain */ }

  check('冷启动首次请求仍能拿到上游档位', seen[0] === 'high')
  check('prepareCall 期间补齐了能力缓存', resolveCalls >= 1)

  // 第二次请求不应再重复探测（缓存命中）
  const before = resolveCalls
  const prepared2 = await adapter.prepareCall('virtual-router', 'auto')
  for await (const _ of prepared2.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: 'off' })) { /* drain */ }
  check('能力缓存命中，不重复探测', resolveCalls === before)
}

// ── 14. 绕过 prepareCall 直接调 stream()，档位也不能被静默丢弃 ──
{
  const seen = []
  const home = makeHome('noprepare')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain: ['mock/a'] }))
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => [{ id: 'a' }],
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: model,
        reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      }),
      stream(opts) {
        seen.push(opts.reasoningEffort)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    webServer: { register: () => () => {} },
  }, {})

  // 不调 prepareCall，直接 stream（模拟其它插件/HMR 竞态路径）
  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: 'off' }))
  check('直接调 stream() 也能正确翻译 off 档（不被丢弃）', seen[0] === 'off')

  seen.length = 0
  await drain(adapter.stream({ provider: 'virtual-router', model: 'auto', reasoningEffort: 'max' }))
  check('直接调 stream() 也能正确翻译 max 档 → high', seen[0] === 'high')
}

console.log(`\n阶段9: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)


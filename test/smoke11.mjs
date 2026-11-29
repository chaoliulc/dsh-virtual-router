// smoke test 阶段11：聊天窗口（agent loop）路径
// 聊天窗口与外部 API 走的是两条不同链路，必须都验证：
//   API      : llm.stream({provider:'virtual-router', model:'auto'})
//   Chat     : llm.prepareCall(...) → preparedCall.stream(request)   ← dsh-agent-loop
// 另外验证 providerRetryPolicy 不再让宿主叠加内层重试。
// 运行：node test/smoke11.mjs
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
const drain = async (s) => { for await (const _ of s) { /* drain */ } }

function makeHome(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dshvr-smoke11-${tag}-`))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  return home
}

/** 挂载插件，返回 adapter 与调用记录 */
function mount(seqChain, streamImpl, state) {
  const home = makeHome('x')
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain, ...state }))
  const tried = []
  let adapter = null
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_ids, a) { adapter = a },
      listProviders: () => ['mock'],
      listModels: async () => seqChain.map((id) => ({ id: id.split('/')[1] })),
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
      stream(opts) { tried.push(`${opts.provider}/${opts.model}`); return streamImpl(opts) },
    },
    webServer: { register: () => () => {} },
  }, {})
  return { adapter, tried }
}

const okStream = () => (async function* () {
  yield { type: 'text-delta', index: 0, text: 'ok' }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

// ── 1. 聊天窗口链路：prepareCall → preparedCall.stream ──
{
  const { adapter, tried } = mount(['mock/a'], okStream)
  // 完全模拟 dsh-agent-loop 的调用序列
  const prepared = await adapter.prepareCall('virtual-router', 'auto')
  check('prepareCall 返回 model', !!prepared.model && prepared.model.id === 'auto')
  check('prepareCall 返回 model.provider = virtual-router', prepared.model.provider === 'virtual-router')
  check('prepareCall 返回 stream 函数', typeof prepared.stream === 'function')

  const chunks = []
  for await (const c of prepared.stream({ provider: 'virtual-router', model: 'auto', messages: [] })) {
    chunks.push(c)
  }
  check('聊天链路能拿到文本增量', chunks.some((c) => c.type === 'text-delta' && c.text === 'ok'))
  check('聊天链路能拿到 finish', chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'))
  check('聊天链路确实落到上游模型', tried.length === 1 && tried[0] === 'mock/a')
}

// ── 2. 聊天窗口也要能自动切换（核心问题） ──
{
  let n = 0
  const { adapter, tried } = mount(['mock/a', 'mock/b', 'mock/c'], () => {
    n += 1
    if (n === 1) {
      return (async function* () {
        const e = new Error('余额不足，请充值')
        e.code = 'QUOTA'
        e.failure = { code: 'QUOTA', message: '余额不足，请充值' }
        throw e
      })()
    }
    return okStream()
  })

  const prepared = await adapter.prepareCall('virtual-router', 'auto')
  const chunks = []
  for await (const c of prepared.stream({ provider: 'virtual-router', model: 'auto', messages: [] })) {
    chunks.push(c)
  }
  check('聊天链路：首个模型额度不足时自动切到下一个', tried.join(',') === 'mock/a,mock/b')
  check('聊天链路：切换成功后正常返回内容', chunks.some((c) => c.type === 'text-delta'))
}

// ── 3. 聊天链路：全部失败时才抛错 ──
{
  const { adapter, tried } = mount(['mock/a', 'mock/b'], () => (async function* () {
    const e = new Error('quota')
    e.code = 'QUOTA'
    e.failure = { code: 'QUOTA', message: 'quota' }
    throw e
  })())
  const prepared = await adapter.prepareCall('virtual-router', 'auto')
  let thrown = null
  try { await drain(prepared.stream({ provider: 'virtual-router', model: 'auto', messages: [] })) }
  catch (e) { thrown = e }
  check('聊天链路：全部候选失败后向上抛错', thrown !== null)
  check('聊天链路：确实尝试了全部候选', tried.join(',') === 'mock/a,mock/b')
  check('聊天链路：抛出的错误带 failure（宿主可归一化）',
    thrown !== null && !!thrown.failure && thrown.failure.code === 'QUOTA')
}

// ── 4. 模型选择器可见性：listProviders + listModels + resolveModelInfo ──
{
  const { adapter } = mount(['mock/a'], okStream)
  // dsh-api-session-controller/catalog.ts 的 buildModelCatalog 就是这样取模型的
  const info = adapter.providerInfo('virtual-router')
  check('providerInfo.id 与 provider 一致（宿主会校验）', info.id === 'virtual-router')
  check('providerInfo.name 非空（宿主会校验）', typeof info.name === 'string' && info.name.length > 0)

  const models = await adapter.listModels('virtual-router')
  check('listModels 返回 auto 模型', models.length === 1 && models[0].id === 'auto')
  check('listModels 的 provider 字段正确', models[0].provider === 'virtual-router')

  const resolved = await adapter.resolveModel('virtual-router', 'auto')
  check('resolveModel 的 provider/id 与请求一致（normalizeModelInfo 校验）',
    resolved.provider === 'virtual-router' && resolved.id === 'auto')
}

// ── 5. 重试策略：不得让宿主叠加内层重试 ──
{
  const { adapter } = mount(['mock/a'], okStream)
  const policy = adapter.providerRetryPolicy('virtual-router')
  check('声明了 providerRetryPolicy（不再交给宿主默认值）', policy !== undefined)
  check('maxRetries = 0（避免与降级链叠加放大）', policy && policy.maxRetries === 0)
  check('retryableCodes 非空（宿主 schema 要求）',
    policy && Array.isArray(policy.retryableCodes) && policy.retryableCodes.length > 0)
}

console.log(`\n阶段11: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

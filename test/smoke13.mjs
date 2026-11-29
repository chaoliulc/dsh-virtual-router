// smoke test 阶段13：失败原因的可定位性
// 聊天窗口/API 的失败提示必须能回答「哪个模型、什么原因、下一步做什么」。
// 旧行为：上游回 "provider error" 或空 message 时，用户只看到 "provider error"，
// 无法定位到具体模型，也不知道该充值、换 IP 还是等上游恢复。
// 运行：node test/smoke13.mjs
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

/** 挂载插件；failures 为 model -> LlmFailure 映射 */
async function mount(seqChain, failures) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshvr-smoke13-'))
  process.env.DSH_HOME = home
  fs.mkdirSync(path.join(home, 'dsh-virtual-router'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-virtual-router', 'state.json'),
    JSON.stringify({ seqChain }))

  let adapter = null
  const tried = []
  mod.apply({
    logger: { info() {}, warn() {}, error() {} },
    effect: (f) => f(),
    llm: {
      registerAdapter(_i, a) { adapter = a },
      listProviders: () => ['relay'],
      listModels: async () => seqChain.map((id) => ({ id: id.split('/')[1] })),
      resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m }),
      stream(opts) {
        const full = `${opts.provider}/${opts.model}`
        tried.push(full)
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: failures[full] } }
        })()
      },
    },
    webServer: { register: () => () => {} },
  }, {})
  return { adapter, tried }
}

const drain = async (s) => { for await (const _ of s) { /* drain */ } }

// ── 1. 上游原话就是 "provider error" → 必须补上模型标识 ──
{
  const { adapter } = await mount(['relay/a'], {
    'relay/a': { code: 'PROVIDER_ERROR', message: 'provider error' },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('上游只回 "provider error" 时，提示含模型标识',
    thrown !== null && thrown.message.includes('relay/a'))
  check('上游只回 "provider error" 时，提示给出下一步建议',
    thrown !== null && /冷却池|降级顺序|设置/.test(thrown.message))
  check('不再只显示 "provider error"', thrown !== null && thrown.message !== 'provider error')
}

// ── 2. 上游 message 为空 → 也不能只给 "provider error" ──
{
  const { adapter } = await mount(['relay/a'], {
    'relay/a': { code: 'SERVER', message: '' },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('空 message 时提示含模型标识与 code',
    thrown !== null && thrown.message.includes('relay/a') && thrown.message.includes('SERVER'))
  check('空 message 时不是无信息量的 "provider error"',
    thrown !== null && thrown.message !== 'provider error')
}

// ── 3. 上游有具体原因 → 原话必须保留 ──
{
  const { adapter } = await mount(['relay/a'], {
    'relay/a': { code: 'IPM_LIMIT_EXCEEDED', message: 'egress IP quota exceeded', status: 429 },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('上游具体原因原样保留', thrown !== null && thrown.message.includes('egress IP quota exceeded'))
  check('同时附上模型标识与 code',
    thrown !== null && thrown.message.includes('relay/a') && thrown.message.includes('IPM_LIMIT_EXCEEDED'))
  check('rawMessage 保留纯净原文（供分类）',
    thrown !== null && thrown.failure.rawMessage === 'egress IP quota exceeded')
}

// ── 4. 全部候选失败 → 汇总所有原因，而不是只报最后一个 ──
{
  const { adapter, tried } = await mount(['relay/a', 'relay/b', 'relay/c'], {
    'relay/a': { code: 'QUOTA', message: '余额不足' },
    'relay/b': { code: 'IPM_LIMIT_EXCEEDED', message: 'egress IP quota exceeded' },
    'relay/c': { code: 'SERVER', message: 'upstream 502' },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('确实尝试了全部 3 个候选', tried.length === 3)
  check('汇总提示含"所有候选模型均失败"', thrown !== null && thrown.message.includes('所有候选模型均失败'))
  check('汇总里能看到第 1 个模型的"余额不足"', thrown !== null && thrown.message.includes('余额不足'))
  check('汇总里能看到第 2 个模型的 IP 配额问题', thrown !== null && thrown.message.includes('quota exceeded'))
  check('汇总里能看到第 3 个模型的 502', thrown !== null && thrown.message.includes('502'))
  check('汇总里标注了共尝试几个模型', thrown !== null && thrown.message.includes('3'))
}

// ── 5. 分类隔离：补充文案不得影响失败分类 ──
{
  // 原文是纯传输错误（无额度/限流关键词），补充文案里有「虚拟路由」「降级」等词
  const { adapter } = await mount(['relay/a'], {
    'relay/a': { code: 'TRANSPORT', message: '' },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }

  const kindByRaw = mod.classifyFailure('TRANSPORT', thrown.failure.rawMessage || '')
  const kindByDesc = mod.classifyFailure('TRANSPORT', thrown.message)
  check('分类基于原文（rawMessage 与原 message 结果一致）', kindByRaw === kindByDesc)
  check('纯传输错误仍判 transient（未被补充文案误伤）', kindByRaw === 'transient')
}

// ── 6. 单模型失败时不做无意义的汇总 ──
{
  const { adapter } = await mount(['relay/a'], {
    'relay/a': { code: 'QUOTA', message: '余额不足' },
  })
  let thrown = null
  try { await drain(adapter.stream({ provider: 'virtual-router', model: 'auto' })) } catch (e) { thrown = e }
  check('只尝试 1 个模型时不加汇总前缀',
    thrown !== null && !thrown.message.includes('所有候选模型均失败'))
  check('单模型失败仍保留原因与模型标识',
    thrown !== null && thrown.message.includes('余额不足') && thrown.message.includes('relay/a'))
}

console.log(`\n阶段13: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

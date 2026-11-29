// smoke test 阶段16：DSH 官方插件规范合规性
// 参考 @dsh-plugin-dev：函数形态插件应导出 name / inject / Config(schema) / apply，
// 且不得有模块级副作用（所有注册通过 ctx 完成，随 fiber 清理）。
// 运行：node test/smoke16.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let failCount = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  PASS', name) }
  else { failCount++; console.log('  FAIL', name) }
}

const src = fs.readFileSync(path.join(root, 'src', 'index.ts'), 'utf8')
const mod = await import('../dist/index.js')

// ── 1. 必需导出 ──
check('导出 name（kebab-case）', typeof mod.name === 'string' && /^[a-z][a-z0-9-]*$/.test(mod.name))
check('name 与 package.json 一致', mod.name === JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name)
check('导出 inject 数组', Array.isArray(mod.inject) && mod.inject.length > 0)
check('导出 apply 函数', typeof mod.apply === 'function')

// ── 2. Config 必须是 Schemastery schema（规范硬规则 #6）──
check('导出 Config 且为 schema 函数', typeof mod.Config === 'function')
{
  const withDefaults = mod.Config({})
  check('schema 填充全部默认值',
    withDefaults.enabled === true &&
    Array.isArray(withDefaults.modelChain) &&
    Number.isFinite(withDefaults.cooldownMs) &&
    Array.isArray(withDefaults.triggerCodes) &&
    typeof withDefaults.coolDeadModels === 'boolean')
}
// 非法配置必须响亮失败（规范：配置错误要响亮）
{
  let threw = false
  try { mod.Config({ cooldownMs: -1 }) } catch { threw = true }
  check('非法 cooldownMs 被 schema 拒绝', threw)
}

// ── 3. 无模块级副作用 ──
{
  const lines = src.split('\n')
  let inBlock = false
  const offenders = []
  lines.forEach((line, i) => {
    const t = line.trim()
    if (t.startsWith('/*')) inBlock = true
    if (inBlock) { if (t.includes('*/')) inBlock = false; return }
    if (!t || t.startsWith('//') || t.startsWith('*')) return
    if (line !== t) return  // 只看顶层
    if (/^(export |import |const |let |var |function |class |interface |type |}$)/.test(t)) return
    if (/^[)\]}]/.test(t)) return
    offenders.push(`L${i + 1}: ${t.slice(0, 60)}`)
  })
  check('无模块级可执行语句（注册都在 apply 内）', offenders.length === 0)
  if (offenders.length) for (const o of offenders) console.log('       ', o)
}

// ── 4. 资源注册走 ctx（随 fiber 自动清理）──
{
  const applyIdx = src.indexOf('export function apply')
  const body = src.slice(applyIdx)
  check('适配器通过 ctx 注册（registerAdapter）', body.includes('ctx.llm.registerAdapter') || body.includes('llm.registerAdapter'))
  check('HTTP 路由包在 ctx.effect 内', /ctx\.effect\(\(\)\s*=>\s*ctx\.webServer\.register/.test(body.replace(/\n\s*/g, ' ')))
  check('卸载时 flush 状态（ctx.effect dispose）', /ctx\.effect\(\(\)\s*=>\s*\(\)\s*=>/.test(body.replace(/\n\s*/g, ' ')))
}

// ── 5. package.json 元数据完整 ──
{
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  check('声明 dsh.bundle.patch', pkg.dsh?.bundle?.patch === './cordis.patch.yml')
  check('声明 exports["."]', typeof pkg.exports?.['.'] === 'string')
  check('files 含构建产物与 patch', Array.isArray(pkg.files) && pkg.files.includes('cordis.patch.yml'))
  check('schemastery 声明为 dependencies（与官方插件一致）',
    typeof pkg.dependencies?.['@deepseek-ai/schemastery'] === 'string')
  check('lockfile 已同步（CI --frozen-lockfile 需要）', (() => {
    const lock = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8')
    const importer = lock.slice(lock.indexOf('  .:'), lock.indexOf('packages:'))
    return /dependencies:\s*\n\s+'@deepseek-ai\/schemastery':/.test(importer)
  })())
}

// ── 6. 代码风格：无遗留 TODO/FIXME/调试输出 ──
{
  const files = ['src/index.ts', 'src/client.ts', 'src/shared.ts']
  const bad = []
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8')
    if (/\b(TODO|FIXME|XXX|HACK)\b/.test(text)) bad.push(`${f}: 含 TODO/FIXME`)
    // 排除注释中的 console 说明
    const codeLines = text.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    if (codeLines.some((l) => /console\.(log|debug)\(/.test(l))) bad.push(`${f}: 含 console.log/debug`)
  }
  check('无 TODO/FIXME 与调试输出', bad.length === 0)
  if (bad.length) for (const b of bad) console.log('       ', b)
}

console.log(`\n阶段16: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

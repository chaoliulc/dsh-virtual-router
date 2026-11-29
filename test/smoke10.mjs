// smoke test 阶段10：客户端样式必须跟随宿主主题
// - CSS 里不得有裸色值（必须走 --dsw-alias-* / --dsw-static-* 令牌）
// - 每个 var() 都必须带 fallback（令牌缺失时不至于无色/透明）
// - 档位/尺寸类令牌名必须真实存在于宿主主题包
// 运行：node test/smoke10.mjs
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

const client = fs.readFileSync(path.join(root, 'src', 'client.ts'), 'utf8')
const cssStart = client.indexOf('const CSS = `')
const cssEnd = client.indexOf('`;', cssStart)
const css = client.slice(cssStart + 'const CSS = `'.length, cssEnd)

check('找到客户端 CSS 块', cssStart >= 0 && cssEnd > cssStart)

// ── 1. 剥掉 var(...) 后不得残留裸色值 ──
function stripVar(cssText) {
  let out = ''
  let k = 0
  while (k < cssText.length) {
    const at = cssText.indexOf('var(', k)
    if (at === -1) { out += cssText.slice(k); break }
    out += cssText.slice(k, at)
    let depth = 1
    let p = at + 4
    while (p < cssText.length && depth > 0) {
      if (cssText[p] === '(') depth += 1
      else if (cssText[p] === ')') depth -= 1
      p += 1
    }
    k = p
  }
  return out
}
const bare = [...stripVar(css).matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((m) => m[0])
check('CSS 中无裸色值（全部走主题令牌）', bare.length === 0)
if (bare.length) console.log('       残留裸色值:', bare.join(' '))

// ── 2. 每个 var() 都必须带 fallback ──
const allVars = [...css.matchAll(/var\(--[a-z0-9-]+/g)].length
const withFallback = [...css.matchAll(/var\(--[a-z0-9-]+,\s*[^)]+\)/g)].length
check('每个 var() 都带 fallback（共 ' + allVars + ' 处）', allVars > 0 && withFallback === allVars)
if (withFallback !== allVars) console.log(`       带 fallback ${withFallback} / ${allVars}`)

// ── 3. 令牌名必须真实存在于宿主主题（能定位到 DSH 安装时才校验） ──
//
// 注意：这里**不能硬编码本机路径**。主题包位于 DSH 安装目录内，
// 各平台/版本都不同（macOS .app、Windows Program Files、Linux /opt 或 npm 全局）。
// 做法：
//   1. 优先读环境变量 DSH_THEME_ENTRY（CI 或特殊安装可显式指定）；
//   2. 否则在若干常见安装位置里探测；
//   3. 都找不到就跳过（本机没装 DSH / 非标准安装），不让测试失败。
const themeCandidates = [
  process.env.DSH_THEME_ENTRY,
  // macOS
  '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/lib/client.js',
  // Windows
  path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js'),
  // Linux
  '/opt/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/lib/client.js',
  // 若本仓库自身装了该依赖（devDependency 场景）
  path.join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js'),
].filter((p) => typeof p === 'string' && p !== '')

const THEME = themeCandidates.find((p) => { try { return fs.existsSync(p) } catch { return false } })
if (THEME !== undefined) {
  const theme = fs.readFileSync(THEME, 'utf8')
  const used = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))]
  const missing = used.filter((v) => !theme.includes(v + ':'))
  check('用到的主题令牌在宿主中都存在（共 ' + used.length + ' 个）', missing.length === 0)
  if (missing.length) console.log('       宿主中不存在的令牌:', missing.join(' '))
} else {
  console.log('  SKIP 未找到宿主主题包（可设 DSH_THEME_ENTRY 指定路径），跳过令牌存在性校验')
}

// ── 4. 必须真正引用主题令牌，而不是只写 fallback ──
check('引用了 label/border/bg 三类语义令牌', [
  '--dsw-alias-label-primary',
  '--dsw-alias-border-l2',
  '--dsw-alias-bg-layer-2',
].every((t) => css.includes('var(' + t)))

// ── 5. 按钮不得被相邻输入框挤成竖排（布局回归） ──
check('按钮声明 white-space: nowrap', /\.dshvr-btn\s*\{[^}]*white-space:\s*nowrap/.test(css))
check('行内输入框可收缩（flex: 1 1 auto）', /\.dshvr-row\s*>\s*\.dshvr-input\s*\{[^}]*flex:\s*1 1 auto/.test(css))

// ── 6. 仓库内不得出现个人绝对路径 / 敏感凭据（防止提交到 GitHub 泄露） ──
{
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])
  // 只扫「代码/配置」文件。文档（.md）天生需要用示例说明「什么是禁止的」，
  // 把规则文档本身判为违规只会逼人删掉规则说明，反而降低安全性。
  const CODE_EXT = /\.(ts|js|mjs|cjs|json|yml|yaml)$/
  const PATTERNS = [
    { re: /\/Users\/(?!<|\$|\{|example)[A-Za-z0-9._-]+/, label: 'macOS 用户目录' },
    { re: /\/home\/(?!<|\$|\{|example)[A-Za-z0-9._-]+/, label: 'Linux 用户目录' },
    { re: /[A-Za-z]:\\Users\\(?!<|\$|\{|example)[A-Za-z0-9._-]+/, label: 'Windows 用户目录' },
    { re: /\bsk-[A-Za-z0-9]{16,}/, label: 'OpenAI 风格密钥' },
    { re: /\bgh[pous]_[A-Za-z0-9]{16,}/, label: 'GitHub 令牌' },
    { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS Access Key' },
    { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, label: 'Slack 令牌' },
    { re: /\bsocks5:\/\/(?!127\.0\.0\.1)/, label: '非本机 socks5 代理' },
    { re: /\bhttps?:\/\/[^\s"'`]*:(?:[^\s"'`/]{3,})@/, label: 'URL 内嵌密码' },
    // 个人邮箱：只拦「真实邮箱形态」，放行依赖包名/SSH 语法/示例占位。
    // git 提交元数据里的邮箱由 git 自身产生，不在本扫描范围（也无需扫描）。
    {
      re: /(?<![@\w.-])[A-Za-z0-9._%+-]+@(?!github\.com\b|users\.noreply|example\.|schema|types\.|deepseek|pnpm|liustack|tt-a1i)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/,
      label: '个人邮箱',
    },
  ]
  const offenders = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue
      const p = path.join(dir, name)
      const st = fs.statSync(p)
      if (st.isDirectory()) { walk(p); continue }
      if (!CODE_EXT.test(name)) continue
      // 扫描器自身含这些正则字面量
      if (p.endsWith(path.join('test', 'smoke10.mjs'))) continue
      const text = fs.readFileSync(p, 'utf8')
      for (const { re, label } of PATTERNS) {
        if (re.test(text)) offenders.push(`${path.relative(root, p)} → ${label}`)
      }
    }
  }
  walk(root)
  check('仓库内无个人绝对路径 / 凭据泄露（代码与配置）', offenders.length === 0)
  if (offenders.length) for (const o of offenders) console.log('      ', o)
}

console.log(`\n阶段10: ${pass} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)

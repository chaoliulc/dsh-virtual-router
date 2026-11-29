// 构建后处理：移除 dist/client.js 末尾的 `export {};`。
// tsconfig 为 NodeNext + package.json "type":"module"，TypeScript 会给无导入导出的
// 文件也补上 `export {};`；而浏览器半由 window.__ModuleLoader__ 以经典脚本加载，
// 遇到 export 会抛 "Unexpected token 'export'"。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = path.join(root, 'dist', 'client.js')

const before = fs.readFileSync(target, 'utf8')
const after = before.replace(/\n?export\s*\{\s*\}\s*;?\s*$/m, '\n')

if (after === before) {
  console.log('[postbuild] dist/client.js 无需修改')
} else {
  fs.writeFileSync(target, after, 'utf8')
  console.log('[postbuild] 已移除 dist/client.js 末尾的 export {};')
}

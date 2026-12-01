# 贡献指南

## 开发环境

```bash
pnpm install
pnpm build   # tsc 编译到 dist/
pnpm test    # 203 项 smoke test
```

需要 Node.js 22+ 与 pnpm 9+。

## 遵循 DSH 插件规范

本插件以**函数形态**导出，符合 `@dsh-plugin-dev` 标准：

```ts
export const name = 'dsh-virtual-router'
export const inject = ['llm', 'webServer']
export interface Config { /* ... */ }
export const Config: Schema<Config> = Schema.object({ /* 默认值写在 schema 里 */ })
export function apply(ctx: Context, config: Config) { /* 所有注册经 ctx */ }
```

硬性要求：

- **Config 必须是 Schemastery schema**，不是普通对象；默认值写在 schema，非法配置加载时失败
- **所有注册走 ctx**（`ctx.llm.registerAdapter` / `ctx.effect(() => ctx.webServer.register(...))`），随 fiber 卸载自动撤销
- **无模块级副作用**：不在模块作用域创建资源或注册
- **必需依赖用 `inject` 声明**，可选依赖用 `ctx.get()`

`test/smoke16.mjs` 会自动校验以上规范。

## 项目结构

```
src/index.ts     主进程：LLM 适配器、降级逻辑、RPC 路由、状态持久化
src/client.ts    浏览器：设置面板 UI（React）
src/shared.ts    前后端共享的类型与 RPC 通道
test/            smoke test（mock ctx 直接调用 apply）
cordis.patch.yml DSH bundle patch：插件注册与默认配置
```

## 约定

- **不手工编辑** `dist/`，它是 `src/` 的构建产物；改源码后 `pnpm build` 重新生成
- `src/index.ts` 与 `src/client.ts` 顶部的 `// @ts-nocheck` 是为规避宿主类型依赖，修改时请自行保证类型正确
- 改动持久化结构时，`loadState()` 需容忍旧字段缺失或类型异常（不因单字段报错而丢全部数据）
- 新增 RPC 端点需同步三处：`shared.ts` 的 `Endpoint` 类型、`index.ts` 的 `dispatch`、前端调用
- 改失败分类逻辑时同步更新 `test/smoke5.mjs` / `test/smoke6.mjs`

## 与 DSH 协议相关的注意事项

改动适配器相关代码时，以下几点容易踩坑（细节见代码注释与对应测试）：

| 事项 | 后果 |
|---|---|
| 错误事实在 `finish.reason.failure`，不是 `reason.error` | code 恒为 `ERROR`，分类全错 |
| 抛给宿主的错误需带 `failure` 自有属性 | 宿主归一化成 `UNKNOWN`，跳过自动压缩 |
| `block-start` 不算「已产出内容」 | 上游开场报错时无法降级 |
| 虚拟模型必须返回 `context.contextWindow` | 宿主放弃自动压缩 |
| `reasoningEffort` 需翻译成目标模型词汇 | 直接透传会让 DeepSeek 报错，丢弃则用户设置失效 |
| `providerRetryPolicy()` 返回 `maxRetries: 0` | 与宿主重试叠加，一次请求放大 6 倍 |
| `usage` 分片是累计快照 | 直接相加会重复计费 |
| 不透传上游 `replayState` | 跨 provider 失配，刷诊断日志 |
| chunk 里不能有值为 `undefined` 的键 | 宿主无损 JSON 校验失败，整轮回答作废 |

另有两条「必须优先」的规则：**消息含绝对恢复时间时优先长冷却**（否则反复撞耗尽的通道）；
**失败提示可补充定位信息，但分类只能读上游原文**（否则附加词误触发关键词规则）。

## 隐私与安全

仓库内不得出现个人绝对路径、密钥/令牌、个人邮箱、非本机代理、URL 内嵌密码。
`test/smoke10.mjs` 会扫描并拦截；`.gitignore` 已覆盖 `state.json`、`.env`、日志、`.tgz`。

需要访问本机安装的宿主包（如主题包）时，用 `DSH_THEME_ENTRY` 环境变量或跨平台探测，
找不到时跳过而不是失败——否则 CI 必红。

## 提交前检查

```bash
pnpm build && pnpm test
```

## 提交信息

使用约定式提交：`feat:` / `fix:` / `docs:` / `test:` / `refactor:` / `chore:`

## 发布

1. 在 `CHANGELOG.md` 顶部新增版本标题，把本次变更归入其中
2. 更新 `package.json` 的 `version`
3. `git tag vX.Y.Z && git push --tags`

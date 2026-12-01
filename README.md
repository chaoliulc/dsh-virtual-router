# dsh-virtual-router

[![CI](https://github.com/chaoliulc/dsh-virtual-router/actions/workflows/ci.yml/badge.svg)](https://github.com/chaoliulc/dsh-virtual-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

DeepSeek Harness 虚拟聚合路由插件。对外暴露一个虚拟模型 `virtual-router/auto`，内部按策略在多个真实模型之间自动降级切换。

## 功能

- 自动扫描宿主已注册的本地模型，也可手动追加 `provider/model`；降级顺序可视化编辑
- 设置页【虚拟路由】面板：**路由配置**（策略、顺序、冷却参数、冷却池）与**用量统计**（按时间筛选、按模型汇总调用次数与 token）
- 故障自动分类冷却：额度/鉴权 → 长冷却；限流 → 短冷却；抖动 → 换下一个；上下文超限 → 直接报错；能解析消息里的恢复时间并冷却到该时刻
- 界面跟随 DSH 主题（浅色 / 深色 / 跟随系统）

## 安装

```bash
# 从 GitHub（pnpm 会自动安装插件自身依赖）
dsh plugin --profile web add github:chaoliulc/dsh-virtual-router

# 本地目录 / tarball
dsh plugin --profile web add /path/to/dsh-virtual-router
dsh plugin --profile web add ./dsh-virtual-router-0.1.0.tgz
```

> 本地目录安装先在仓库目录执行 `pnpm install`：它是软链（`link:`），运行时从仓库自身的
> `node_modules` 解析依赖（如 `@deepseek-ai/schemastery`），缺失会报 `ERR_MODULE_NOT_FOUND`。
> GitHub / tarball 方式不存在此问题。

装完重启 DSH，打开「设置 → 虚拟路由」配置降级顺序即可。

## 使用

模型填 `virtual-router/auto`，Cline / Cursor / DSH 聊天窗口都能用。

- 状态文件：`~/.dsh/dsh-virtual-router/state.json`（卸载重装不丢）
- 用量按天分桶，保留最近 90 天
- 聊天窗口与外部 API 走不同链路，但都经过本适配器，自动降级同样生效

## 故障分类

| 分类 | 触发条件 | 冷却 |
|---|---|---|
| 额度/鉴权 | `QUOTA` / `AUTH` / `INVALID_CREDENTIAL`，或消息命中余额不足、密钥无效等 | 长冷却（默认 10 分钟） |
| 额度窗口耗尽 | 消息含明确恢复时间 + 配额/限流提示（含 `HTTP_429`） | 冷却到该恢复时刻 |
| 账号级停用 | 「所有账号均不可用」「账号被停用」等 | 长冷却，含恢复时间则冷却到该时刻 |
| 限流 | `RATE_LIMIT`、rate limit / too many requests、裸 `provider error` | 短冷却（默认 1 分钟） |
| 抖动 | `SERVER` / `TIMEOUT` / `TRANSPORT` / `EMPTY_RESPONSE`、未知错误 | 不冷却，换下一个；5 分钟内连续 3 次自动熔断 |
| 不可降级 | `CONTEXT_WINDOW_EXCEEDED` / `IMAGE_OFFLOAD_REQUIRED` | 直接报错 |

恢复时间支持 `2026-11-30T00:00:00Z`、`2026-11-30 12:34:56 (UTC+08:00)`、无时区（按 UTC）三种写法，时区偏移会正确换算。

> 说明：上游若在**已产出内容之后**才报错，流式协议下无法中途换模型，只能转发错误——但该模型会被冷却。

## 参数

在「设置 → 虚拟路由 → 参数」里可调：

| 参数 | 说明 | 默认 |
|---|---|---|
| 冷却毫秒（额度/鉴权） | 额度类失败的长冷却时长 | 600000（10 分钟） |
| 限流冷却毫秒 | 限流类失败的短冷却时长 | 60000（1 分钟） |
| 最大尝试模型数 | 一次请求最多试几个模型 | 3 |
| 模型不存在时自动加入冷却池 | 上游返回 `model not found` 时把该模型冷却 6 小时 | 关闭 |

> 链上模型很多（比如几十个）时，把「最大尝试模型数」调大（5~8）能让降级更充分。
> 若某些模型已被上游下架（反复 `HTTP_404 model not found`），勾选「自动加入冷却池」
> 可避免它们每次白占一个尝试名额。

以上参数也可在 `cordis.patch.yml` 的 `config` 里预设（部署级默认值），面板保存的值优先。

## 配置优先级

1. 状态文件 `~/.dsh/dsh-virtual-router/state.json`（面板保存的参数）
2. `cordis.patch.yml` 的 `enabled` / `modelChain` / `cooldownMs` / `triggerCodes` / `coolDeadModels`（初始值，经 `Config` schema 校验）
3. `Config` schema 中声明的默认值（最终兜底）

## 开发

```bash
pnpm install
pnpm build   # tsc 编译到 dist/
pnpm test    # 203 项 smoke test
```

插件按 DSH 官方规范以函数形态导出 `name` / `inject` / `Config`（Schemastery schema）/ `apply`；
所有注册经 `ctx` 完成，随 fiber 卸载自动撤销。详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE)

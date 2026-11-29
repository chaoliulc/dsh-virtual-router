# Changelog

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-11-30

首个版本。

- 虚拟模型 `virtual-router/auto`：自动扫描宿主已注册的模型，按策略在多模型之间降级切换
- 降级顺序可视化编辑：勾选加入、上下排序；也可手动追加 / 删除 `provider/model`
- 降级策略：顺序 / 可用性 / 轮询 / 随机
- 故障分类冷却：额度/鉴权长冷却、限流短冷却、网络抖动只换模型、上下文超限直接报错；能解析错误消息里的恢复时间
- 冷却池面板：展示冷却中的模型、剩余时间与进池原因，支持一键解冻
- 用量统计：按时间范围筛选，按模型汇总调用次数与 token，表头可排序
- 参数面板：冷却时长、最大尝试模型数、模型不存在时自动进冷却池
- 设置面板跟随 DSH 主题（浅色 / 深色 / 跟随系统）
- 状态原子写入 `~/.dsh/dsh-virtual-router/state.json`，卸载重装不丢

[0.1.0]: https://github.com/chaoliulc/dsh-virtual-router/releases/tag/v0.1.0


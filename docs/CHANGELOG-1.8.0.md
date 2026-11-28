# Nexus 1.8.0 发布说明

`dsh-nexus@1.8.0`，基于 1.7.1 的复用／交接能力合入 1.8 修复；目标 DSH `0.2.2-rc.5`，Node `>=24.9.0`。

| 模块 | 主要变化 | 复核入口 |
|---|---|---|
| 工作区派单 | 保留空闲执行者自动复用、`topic`、`fresh`、`handoff`、`fromTaskId`；独立审查强制隔离。 | `tests/worker-reuse.mjs` |
| 派单策略 | 增加显式 `delegate.dispatch`；默认 `advisory`，仅 `enforced` 强制；旧键 `forceDispatch` 只提醒。 | `tests/force-dispatch.mjs`、`tests/assembly-fixes.mjs` |
| 派单回执与权限 | 回执确认入队后才标记已推送；冷目标的未决锁按阈值保守处理；仅显式开启时向既有目标应用权限模式。 | `tests/delegate-fixes.mjs` |
| 配置守卫 | 确认票按会话及规范化操作参数区分；改进拒绝原因和健康诊断。 | `tests/safety-confirm-slot.mjs` |
| 账本与记忆 | 派单会话分账本、旧路径镜像、读端去重和超限告警；本会话无命中时可只读回退到共享记忆。 | `tests/data-layer-fixes.mjs` |
| 界面与诊断 | 版本状态与前端修订标识、区分主/兼容路由注册、改进装配失败的告警。前端更新后须重启宿主。 | `tests/assembly-fixes.mjs`、`tests/panel-api.mjs` |

此分发件保留插件运行代码、测试、示例配置和许可证，清理旧版现场证据，并以本文件和安装说明替换矛盾的历史文档。此处列的是变更和测试入口，不是全量生产环境验收。请按外层 `VALIDATION.md` 查看本次实际复跑范围。

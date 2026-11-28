# C5 设计决定：让模式跟随 Session，不靠遍历目录清理

**为什么不实现「扫描孤儿并删除」：** `sessionPersistence.stat(id) === undefined` 或 `list()` 没有某个 ID，只说明当前持久后端实例此刻没有看见记录。它们不能证明会话已永久删除。重复查两次、校验摘要、备份、再点一次确认，都不能把「未看见」变成删除证据。

**采用的设计：** 本会话的人类启停选择由宿主的 `command/run` 和 `command/done` 日志承载；根据本会话自己的记录重建模式和变更历史。没有第二份专用模式文件需要在会话消失后回收，未挂载和归档不丢历史，fork 带过来的前缀不代表新会话的同意。Nexus 派单子任务是否显式继承，另看该任务自己的身份与接受边界；普通 fork 不应因此开模式。账本、回执、工作区记忆有各自的生命周期，不是这里所称的「模式文件」，不能借清理模式之名删除。

## rc.5 宿主证据

| 来源 | 可以证明 | 不能证明 |
|---|---|---|
| `@deepseek-ai/dsh-session-persistence/src/index.ts:125–210` | `create/open/flush/stat/list`；实例内新建即可观察；`identity` 是实例级 Symbol，revision 仅同实例同 ID 可比较。 | 没有持久删除 API、墓碑、跨实例「缺席租约」或与 Nexus 文件联动的事务。`flush()` 会写，不是只读探针。 |
| `@deepseek-ai/dsh-session-persistence/README.md:47–57` | 别的实例只见已物化内容；`session/disposed` 收尾时还可能把日志冲刷到盘。 | 看不见可能是未物化/换库/错库，不等于永久消失。 |
| `@deepseek-ai/dsh-session/src/index.ts:1137–1143,1398–1405,1450–1457` | `sessions` 是内存表；`session/disposed` 是 live 对象的 teardown。 | `sessions.get` 缺席、进程退出不是持久删除事件。 |
| `@deepseek-ai/dsh-workspace/README.md:75–79,99–103` | archive 可恢复；移除工作区不删会话历史。 | 侧栏消失、归档和目录缺项均不能授权删除。 |

## 隔离复验

使用包根目录、宿主提供的 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR`；两条命令只在各自新建的临时目录工作，没有部署、联网、读取或清理真实用户 profile。

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& $env:DSH_NODE_EXECUTABLE tests/mode-retention.mjs 2>&1 | Out-String
if ($LASTEXITCODE) {exit $LASTEXITCODE}
& $env:DSH_NODE_EXECUTABLE tests/host-mode-restart.mjs 2>&1 | Out-String
exit $LASTEXITCODE
```

- `mode-retention` 是**被否决方案的反例**，不是提供给用户的清理工具。2026-11-28 在 rc.5 / Electron 44.7.0 / Node 24.21.0 通过：测试用三个真实 JSONL 服务实例。A 创建会话后，同根 B 的 `stat` 和 `list()` 同时空；等 A `flush`，B 才见相同身份。A `close` 后，异根的 C 仍双空而 B 继续看见持久记录。无需扫描用户目录，也不猜测存储布局。
- `host-mode-restart` 于 2026-11-28 由 agent-12 在上述 rc.5 实测 **PASS**：`1 normal→nexus(ui)`、`2 nexus→normal(command)`、`3 normal→nexus(command)`；fork 含三条父 `done` 而仍为普通模式，`extraModeFiles=0`，四类负例都未被启用。第一套宿主实例通过真实 Commands 切换三次并持久化；销毁图后，用第二套实例、同一临时 JSONL 存储的只读 handle 和 `Session.fromRestore` 恢复 detached Session。要求模式及变更时间/来源/顺序一致、干净 profile 中专用模式文件为零；真实 fork、新 Session、首条开启收据被截断/失败、日志读取异常均不能开启。缺少宿主时应记 SKIP。测试不把两套运行时图宣称为重启了桌面 GUI，更不会删除实际 session 来验证。

rc.1 未验证。旧实验副本若曾生成额外文件，本版不会读取它当作同意，也不自动删除它；不要将用户手工保管的备份、真实会话或历史产物误作「孤儿」。

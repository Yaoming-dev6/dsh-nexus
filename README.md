# Nexus 协同中枢

> 当前版本：**1.8.0**（DSH `0.2.2-rc.5` · Node `>=24.9.0`）

Nexus 把**中枢 → 子对话执行 → 带任务号回执 → 中枢验收**放在同一工作区内。中枢不是执行者的上级模型：它是绑定到工作区的会话，负责分工、决定下一步和核对交付物。子对话使用经授权的模型直接工作，不递归创建代理。插件还提供工作区记忆、配置守卫和侧栏工作台。

## 快速开始

1. 先按 [安装与回滚说明](./INSTALL.md) 在独立 profile 验收；不要与注册同名派单工具的旧包同时启用。
2. 新会话及从旧版升级来的会话默认是**普通模式**。在当前对话输入 `/nexus status` 查看模式，`/nexus on` 打开，`/nexus off` 退回普通；也可用当前会话面板的开关。全局 `enabled:true` 只是允许本会话开启，不会自动启用所有会话；`false` 拒绝会话开启。然后在已开启的工作区对话绑定中枢、调用 `hub_status`。普通会话不接收中枢派单指令。中枢可直接做宿主已授权的工作，不因工具名一律派单；派单语义由 `delegate.dispatch` 决定（`enforced` 时中枢不直接读写项目文件或运行命令，`advisory` 只提示；旧键 `delegate.forceDispatch` 仍被识别但已 deprecated，且**只作提醒**，见下节）。
3. 实现、设计、正式报告、关键调研或高风险判断，即使只有一项也用 `hub_plan` 并要求独立审核。临时、无需正式验收的小任务可用 `subagent_delegate`；传 `task`、`expected`，写清允许修改的文件。将并行写任务分到**不同文件/目录**；任务锁针对会话，不是文件系统写锁。
4. 收到 `T-…` 只是已受理。用 `subagent_status` 看进度，用 `subagent_result` 看本单回执；不把 `queued`、`running`、`uncertain` 当成功。`notifyMode` 默认为 `off`，不会自动唤醒中枢。

## 复用、交接和工作量建议

普通派单和侧栏「自动」会优先尝试同一派单方、同目录的空闲专用执行者。传 `topic` 可优先匹配同一主题；传 `fresh:true`（侧栏选「新建专用对话」）可隔离本次工作。人工会话不会被自动接管；已有执行者忙、已归档、上下文余量或角色/权限无法核实时不会强用。`targetSessionId` 仍是显式定向，失败不会偷偷换人；独立审查始终新建。不会删除已有会话。

普通中枢不再因调用 `read`、`edit`、`pwsh` 等工具而被迫派单。可先调用 `subagent_advice({steps:4,growth:1500})`（growth 为预计新增 token），综合步骤数、增量和当前水位给出**本地/委派建议**，不会自动花费或改变授权。原生规划、宿主审批、沙箱、执行者禁再派及审查隔离仍有效。

派单示例（不指定目标，自动选择）：

```json
{"task":"汇总四笔任务的最终状态","topic":"回执对账","handoff":{"goal":"说明取消是否完成","constraints":"只读，不改配置","confirmed":"四单来自同一轮","evidence":"本轮目录下的 chain.json","artifacts":"输出四行对照表","openIssues":"取消通知是否入箱","acceptance":"每行有任务号、终态、证据位置"},"expected":"对账表及未能核实的事项"}
```

供执行者查证的关键事实要显式给出。可用 `fromTaskId` 引用同一派单方、同目录、已完成任务中**父方显式提供**的交接。交接字段各限 2,000 字符，总输入有上限，超限报错而非悄悄截断。不要粘贴密钥；不会自动复制整个母对话，也不保证自动识别未明确交代的隐含事实。计划的上游资料以已验收记录为准，审查任务只使用独立审查材料。

## 派单语义：advisory / enforced

- `delegate.dispatch` 两个值：`advisory`（默认；只在中枢提示词里说明"该派单"，不硬拦工作工具）或 `enforced`（中枢里硬拦 `pwsh`/写文件等工作工具，必须交给子对话）。
- 配置里**不写** `dispatch` 时按旧键推导；两者都没写 → `advisory`。新键优先：同时写 `dispatch` 与 `forceDispatch` 时以 `dispatch` 为准，旧键只留一条迁移提示。
- 旧键 `delegate.forceDispatch` 已 **deprecated**：`true` → 派单模式 `legacy`，状态里标 deprecated。**1.7.1 起 `legacy` 只作委派提醒（不按工具名禁止中枢）**，因为旧键不再是安全边界；`false`/缺省不参与推导。迁移：要硬拦就写 `dispatch:"enforced"`，想放开就写 `"advisory"`，然后把旧键删掉。
- `nexus_status` 的状态行：`dispatch=advisory|enforced|legacy`；如果旧键仍为 `true`，同一行再加 `legacyForceDispatch=on(deprecated)`。`legacy` 与 `advisory` 都不硬拦，差别只在提示词与弃用标记；真正硬拦只有 `dispatch:"enforced"`。
- `nexus_config_set` 也接受 `dispatch`（只认 `advisory|enforced`，非法值直接拒绝）和 `forceDispatch`（兼容旧配置，落盘后状态会标 deprecated）。改完按重启生效处理。

## 账本、记忆与权限

### 账本：per-session 权威 + 旧路径镜像

- **权威**：`<工作区>/.nexus/ledger/<sha256(派单方会话)>/{tasks,progress}.jsonl`。**镜像**：同一内容再追加一份到旧路径 `<工作区>/.nexus/ledger/{tasks,progress}.jsonl`，镜像行带 `mirrorOf=<sha256>`；旧路径第一次创建时首行是 `{"v":1,"mirrorOf":…,"mirrorHeader":true}` 标识，不是任务行。
- 读端（`tasks()`/`progress()`/`tree()`、面板、hub）同时读权威路径与旧路径，逐行去重（比较时忽略 `mirrorOf`）、按 `at` 稳定排序；同一 `taskId` 仍以最后一行为准，历史不会因为镜像翻倍。
- 别的会话写进旧路径的镜像行（`mirrorOf` 不匹配）不会混进本会话视图；旧版留下、没有 `mirrorOf` 的历史行仍可读。镜像写失败只在 failures 留一条，不算账本失败，不影响权威账本。
- 追加改为**单行 `appendFileSync`**（不再每次全量重写）。到 64 MiB 上限时**不静默停更**：返回 `false`、记失败行、置截断标志。`ledgerStatus(root, sessionId)` / `ledgerHealth(sessionId, root)` 给出 `authoritative`、`mirror`、`truncated`、`mirrorTruncated`、`limitBytes`、`sizes`。
- `ledgerHealth.truncated === true` 表示权威账本已到上限，**这一刻起的追加被拒**（旧行还在，不是"状态已是这样"）。此时以任务文件/回执为准，归档或轮转 `.nexus/ledger` 后重开；`mirrorTruncated` 只表示旧路径镜像满了，权威账本仍可能正常。

### 记忆共享：`memory.shared`

- `memory.shared` 默认 `true`：本会话库没命中时，**只读**回退到工作区共享库（`<工作区>/.nexus/memory`，也就是 per-session 目录的父目录）。命中带 `source:"session"|"shared"`，`nexus_memory_search` 的说明里会给出共享条数；同 `factId` 本会话优先并去重。
- 即时运维开关：环境变量 `NEXUS_MEMORY_SHARED=0|false|off|no` **立即**关闭回退（不用重启）；配置 `memory.shared:false` 同样关闭（按重启生效）。默认（未配置）= 开。
- 锚点里最多带 **3 条**共享事实，并与本地锚点共用同一个 token 预算；预算不够时共享行整段让位，本地锚点保留。
- 共享层只读：不 `init`、不写索引、不 flush、不建目录，不会改写既有事实文件；`nexus_memory_stats` 会分别给出 `facts` 与 `sharedFacts`。

### 权限：`inheritPermissions` 与 `inheritPermissionsOnTarget`

- `inheritPermissions`（默认 `true`）：**新建**子对话时把派单方当前生效的 `sandbox/mode` 追加进子会话；继承的是"不更宽"的有效模式，失败则不投递。
- `inheritPermissionsOnTarget`（默认 `false`）：只在**定向到已有对话**时用。`true` 会真的对目标会话 `append('sandbox/mode', {mode, source:'delegation'})` 并**读回核对**——这是对那个人工对话的**持久改写**，不是"本次借用"。写失败或读回不一致只告警、不阻断投递；投递前仍有"目标不得比派单方更宽"的兜底校验。
- 默认 `false` 时完全不碰目标的持久权限，只做"不得更宽"校验。需要给目标升级权限才显式打开；不需要就保持默认，别为了过校验打开它。

## 状态行、版本与 clientRev

- `nexus_status.clientRev`（以及面板 `/api/nexus/status` 的 `clientRev`）= `client.js` 内容 sha256 的**前 8 位**。它用来核对"服务端已升级、页面还是旧 bundle"：改了 `client.js` **必须重启 DSH**（宿主按包注入，刷新页面不会热替换），重启后页面"关于"里的 client 版本应与 `nexus_status.clientRev` 一致。
- `nexus_status.panelRoutes` 形如 `3/2`：`legacy/collab`。`legacy` = `/api/nexus/{config,tree,status}` 三条只读别名；`collab` = `/api/nexus/collab`（GET）与 `/api/nexus/collab/action`（POST）两条，面板六区实际走的是 collab。`registered` 只表示 legacy 三条齐，**`healthy` 才是"面板真的能用"**（legacy 3 条 + collab 2 条都注册成功）；失败原因会照实打出来。
- 版本号：`getVersion()` 每次（1 秒缓存）读 `package.json`，升级后**不重启也能在 `nexus_status` 看到新版本**；`clientRev` 按 `(size, mtime)` 缓存，改 `client.js` 立即变化。状态里的 `version` 与面板 `/api/nexus/status` 的 `version` 同源。
- `moved`：账本/进度里的"有实质进展"标记。`deliver`（消息真正进入目标队列）与终态（`done`/`failed`/`timeout`/`cancelled`/`interrupted`）记 `true`；`queued→running` 只是启动，记 `false`。连续 `moved:false` 会计入打转判定（`ledger.spinningWindow` / `ledger.spinningRepeat`），"没进展"不再被当成正常推进。

## 多阶段：让中枢按依赖推进

`hub_plan` 仅供已绑定中枢。它不会自己循环派单；新版创建的普通阶段可自动复用合适执行者，`stages[].fresh:true` 可要求新建，旧计划不改变投递语义。普通阶段会收到直接上游已验收的交接包或验收说明与任务号。有连续性声明时，仍按原产物/工具/权限边界出票：同一权威产物且原执行上下文仍可信时可以续用该子会话，有污染、权限或目标变化时换单或拒绝，独立审查始终新开。每一次提交、暂停、验收都需要中枢明确操作。各阶段可以独立并行；只有所依赖的前序阶段**经过验收**才开放后续阶段。

```json
{"op":"create","revision":0,"title":"修复导出并验证","stages":[{"key":"fix","task":"修复导出模块，只改 src/export","expected":"说明修改范围并交付补丁"},{"key":"test","task":"验证导出结果，不改实现","expected":"返回测试命令、结果和样例","dependsOn":["fix"]}]}
```

- 先 `status` 获取 `revision`；每次变更使用**最近一次**返回的值，不硬编码后续编号。写入时会检查 revision，防止过期面板或并行请求把另一项决定覆盖。
- `dispatch` 指定 `stage`，可指定授权路由或 `targetSessionId`；仍通过 Nexus 派单，不产生账本以外的子代理。先执行 `fix`，不要预先派出 `test`。
- PTC（仅呈现 `run_code`）等不提供直接派发的预设：用 `prepare` 获取本阶段唯一的 `next.args`，通过已经获准的 `subagent_delegate` 提交原参数一次，再用 `recover(stage,taskId)` 关联。准备不等于投递；同一票据不能被用来发两单，暂停后旧票据不能开工。
- `pause` 只暂停这个计划的新派发；不等于取消已运行的任务，也不影响普通派单。`resume` 恢复。取消单个任务用 `subagent_cancel`。
- `accept` 验的是证据，不是人工填写的模型名。新阶段默认 `cross`，产出完成后按下节派审；验收传 `stage`、产出 `taskId`、`reviewTaskId`、`note`。机械例外仅在创建时明示，并留下原因。成功回执不等于产出质量得到证明。
- 结果不明时，先 `subagent_reconcile` 或查看任务记录。`recover` 将已实际派出的任务、或本阶段的直接重派，按原标识关联回来，不重新派单。无证据时保持待核对，不强制解锁。废弃计划可 `abandon`，必须说明原因，**不会停止任何已派任务**。

## 独立只读审核：产出单不是审查单

1. 新计划默认每阶段 `reviewPolicy:"cross"`。产出单完成后，`hub_plan` 调用 `prepare_review`，传当前 `revision`、`stage`、产出 `taskId` 和 `evidence:{changes,tests,limitations}`。提供足以独立判断的文件/diff、测试命令与实测、未验证部分，别传密钥。准备本身不派单。
2. 原样把 `next.args` 交给 `subagent_delegate` 一次，**新建** `reviewOnly:true` 会话；不能复用生产者或指定现有会话。GPT 默认交公司 Flash，Flash 默认交 Sol，也可选获授权的 Astra。运行中查验只读沙箱和禁止提权；原生执行器仅允许直接 `read/glob/grep`，PTC 的 `run_code` 不放行，只能审提供的材料并说明限制。
3. `recover_review(stage,taskId=审查单)` 关联回执；审查员按票据输出 JSON（含原单 ID/摘要、结论、按严重度的问题及建议）。`resolve_review(stage,taskId=产出单,reviewTaskId=审查单,decisions)` 为**每一项**传 `{id,action:"adopt"或"reject",reason}`。无发现传 `[]`。需改或采纳修订时，旧单不能验收，封存后用新计划重新产出、重审。
4. 双单、所属会话、实际家族和回执都对得上，且处置通过，才允许 `accept`。Sol 和 Astra **不是**两个家族。同家族独立审查必须显式填 `fallbackReason`，会保留意见，但不能解锁下游；能恢复跨家族时用 `revoke_review` 说明理由并重出票据。未知在途单需先核对，不能强撤后再发。

机械、无风险的步骤可在**创建时**写 `reviewPolicy:"mechanical",mechanicalReason:"…"`；不等于跨审。面板显示只读审查身份、审核与验收的区别，正式变更在中枢对话内完成。历史 v1 不会补贴“已跨审”标签。摘要绑定的是任务、路由和回执，不是整个工作区的不可变快照；需要审核特定工件时提供提交号/文件校验值，交付前再核对。

## GPT、DeepSeek 与费用边界

| 选择 | provider | model | effort |
|---|---|---|---|
| GPT Sol | `openai-codex` | `gpt-6.2-sol` | 默认留空；显式值由宿主按该模型检查 |
| GPT Astra | `openai-codex` | `gpt-6.2-astra` | 同上 |
| 公司 DeepSeek | `deepseek-official` | `deepseek-flash` | 建议留空，不套用 GPT 的 `max` |

显式 provider/model 必须成对，不能只填 effort。没有设置默认路由时，新建任务继承父会话选择；可在 [配置示例](./nexus.config.example.json) 的 `delegate` 中填写 `defaultProvider`、`defaultModel`，需要时加 `defaultReasoningEffort`。示例默认不锁定任何模型或推理等级。跨模型不继承另一模型的 effort。宿主会话级授权和实际适配器能力优先于 UI 选项，面板显示一个选项不授予权限。私人的 `deepseek-account` 不可用作默认、继承或回退；公司 API Key、额度或模型失败时报错，不切私人账号。

指定既有目标时不会替它持久换模型；忙碌、路由不明、不符合请求或无法安全恢复时，应稍后重试或新建专用子对话。不要为强行定向而扩大一个人工对话的权限。新建默认继承父沙箱（`inheritPermissions`），定向默认不覆盖目标权限；只有显式打开 `inheritPermissionsOnTarget` 才会把派单方 mode 持久写入目标（见上文「权限」）。

## 与宿主共用时

- Auto 是工具调用审批，不是工件复审。父或目标处于 Auto、原生 Plan 已开/待启用时，本版保守拒绝委派，不自动改模式。中枢可以在宿主当前授权范围内核对；派单被拒并不表示可以跳过审批。
- 原生智能体树与 Nexus 任务树不同。看板卡片、进度条 100%、会话 idle，都不构成 Nexus 验收。PTC 预设的 workflow 偏好不能覆盖执行者不可派单的约束。
- 预算按 agent 私域取压缩器；宿主已有自动压缩时由宿主负责，不二次触发。审查会话跳过 Nexus 记忆采集、锚点与空闲压缩，但宿主仍会保存会话和回执，工作区账本仍记录审计事件。请勿在证据里放密钥或不应交给另一模型的数据。
- 本版识别本机 reasoning-only 守卫的**默认**空正文占位；较早步骤的文本不会顶替最终回执。第三方如改用自定义占位，需重新验证，不用“任何短句即空”这样的模糊规则。

## 会话模式和预算：怎么看数字

`/nexus status` 是查询当前会话，不替其他会话切换。中途 `/nexus on` 的请求和已经生效是两种状态：开放回合内须等下一个回合，普通模式期间的消息不回填；关闭时不会抹掉原有回执或把未能证明撤回的任务标成成功取消。不要用编辑宿主日志或删除 `.nexus` 的方式退回普通模式。

窗口依次取宿主压力服务的实测窗口、当前 provider 声明、保守兜底 **32,768**。预设/兜底值会标为**估算**；没有可用水位的首步显示“未报告”，不是 0%。标记阈值和空闲压缩阈值使用同一份计算，不把窗口总长当可用输入预算。要给某个 provider 单独设定，只在配置的一处声明，例如：

```json
{"providers":{"openai-codex":{"windowTokens":400000,"reservedCompletionTokens":60000,"headroomTokens":16000,"thresholdRatio":0.75,"compactRatio":0.9}}}
```

窗口示例是规划值，不是模型上限承诺；运行时窗口仍优先。未设置新字段时，DeepSeek 沿用旧文本估算与预算：实测窗口 1,048,576、无更小输出上限时，可用输入 727,040、标记 581,632、压缩 668,877。非 DeepSeek 文本按 UTF-8 字节保守估算，再按窗口限制锚点占比；它既不是账单数，也不覆盖工具封装或图片成本。

## 主要设置和数据

| 对象 | 位置 / 行为 |
|---|---|
| 配置 | `<profile>/nexus.config.json`；可用 bundle 的 `configFile` 指向自定义文件。派单语义（`delegate.dispatch`）有 1.5 秒短缓存；旧 `forceDispatch` 不再按工具名拒绝工作；其余设置按重启生效处理。 |
| 任务 / 回执 | `delegate.dataDir`（空则 `<profile>/subagent-delegate`）下的 `tasks` / `receipts`；委派、面板、中枢共用同一存储根。 |
| 中枢工作计划 | `<profile>/nexus-plans/`，以工作区和中枢共同区分；历史计划在 `history/`。 |
| 会话模式 | 按会话保存切换记录，绑定会话身份；查询不创建工作区存储。全局总闸关闭时不执行本会话的 Nexus 工作。 |
| 工作区账本 / 记忆 | 账本权威在 `.nexus/ledger/<sha256(派单方会话)>/`，旧路径 `.nexus/ledger/*.jsonl` 是带 `mirrorOf` 的镜像（读端自动合并去重）；记忆按会话在 `memory/by-session/` 下隔离，`memory.shared`（默认开）只读回退到工作区共享库。不扫描旧共享库补历史；显式 `memoryRoot` 也需满足当前工作区归属。 |
| 安全检查 | `nexus_safety_*`；还原工具默认只预览，实际写回需退出宿主，再明确指定快照、`-Apply` 和预览提供的 `-ConfirmDigest`。参见[恢复手册](./docs/SAFETY.md)。 |

面板用于绑定、派发、观察、查看回执和对单项任务采取动作；中枢计划通过对话工具管理。记忆检索是关键词匹配；token 估算不是模型账单。压缩以宿主提供的真实窗口和压力为依据，离线测试不能证明线上延迟或真实压缩质量。

## 规格、连续性与验证

- [1.8.0 发布说明](./docs/CHANGELOG-1.8.0.md) · [安装与回退](./INSTALL.md)
- [同产物续用与换会话的判断、六项交接及示例](./docs/CONTINUITY.md) · [安全、写入范围、故障与恢复](./docs/SAFETY.md)
- 配置与任务根仅认本 profile 内独立的管理用位置；旧外部配置/任务目录须先备份、核对并由管理员迁移，插件不替用户搬动数据。会话工具不能更改存储根。读取屏幕上最新模式后再决定是否启用，核查前不要把已有 writable profile 作为隔离夹具。

```powershell
node tools/verify-pack.mjs
node tests/e2e.mjs
# 在临时副本运行完整资格回归；检测到本机 DSH 时额外使用真实 rc.5 组件
node tests/qualify.mjs
```

使用安装要求所列 Node 版本。离线套件检验候选代码与宿主替身契约，**不是三款付费模型真实推理成功的证明**。正式启用前，在独立 profile 对每款已授权模型各执行一单无副作用任务，核对实际请求模型、消息对应的回合、任务终态和唯一回执。
## 回执：自动任务化（1.6.1 起）

子对话完成后，回执不再只是磁盘文件，而是**一条可处理的任务**推回中枢：

- 任务卡（followup）：`【Nexus 回执任务】<任务号> · <状态>` + 标题 / 耗时 / 投递方式 / 摘要 / 回执路径 / 处理步骤
- 任务条目：`<profile>/subagent-delegate/inbox/<中枢会话id>/<任务号>.json`，字段含 `durationSec`、`seen`、`processedAt`
- 处理完调 `subagent_ack({ id })` 标记已处理；`subagent_result({ id, full:true })` 读全文
- 中枢**空闲** → followup 长卡；中枢**正在跑回合** → 5 行短卡按 `next-step` 投递，**下一个 step 就送达**（1.6.2 起；`delegate.receiptMidTurn:false` 回到等回合结束）
- 相关配置：`delegate.notifyHub`（默认 true，中枢必推）、`delegate.receiptMode`（task|message|off，默认 task）、`delegate.reconcileStaleMinutes`（默认 30，未决锁自动释放阈值）、`delegate.receiptMidTurn`（默认 true，回合内即时投递；false 关闭）
- 四个键都可写进 `nexus.config.json`，也可用 `nexus_config_set` 修改；非法值回落默认值并给 warning

普通对话不受影响：仍只落盘，不会被叫醒。

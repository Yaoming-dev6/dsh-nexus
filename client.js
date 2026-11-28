// dsh-nexus 浏览器客户端产物。
// 宿主契约 window.__ModuleLoader__.load({id,factory}) 没有版本字段（id 必须等于包名），
// 浏览器按 id 复用已加载的工厂，所以「改了 client.js 但不重启」会继续跑旧组件。
// 产物身份用服务端算的 clientRev（本文件 sha256 前 8 位）核对：nexus_status.clientRev 与面板
// 「关于」里显示的 client 摘要要一致；改本文件必须重启 DSH 才会生效。
window.__ModuleLoader__.load({id:'dsh-nexus',factory(require){
  const React=require('react');
  const {createElement:h,useEffect,useMemo,useRef,useState,useSyncExternalStore}=React;
  const NS='nexus12',KIND='nexus-dashboard',KEY='dsh-nexus/dashboard',API='/api/nexus/collab',FOOTER='conversation.session.header.actions.subagent.footer';
  const VERSION='',PREF_KEY='dsh.nexus.v12.timeline',WS_KEY='dsh.nexus.v12.workspace';
  const zh={
    title:'天枢 Nexus',subtitle:'工作区中枢与原生派单',overview:'概览',tasks:'任务',settings:'配置',
    refresh:'刷新',refreshing:'正在刷新…',updated:'更新于',never:'尚未更新',stale:'连接中断 · 显示上次数据',
    loading:'正在读取…',trouble:'操作未完成',retry:'重试',close:'关闭',cancel:'取消',confirm:'确认',back:'返回',
    copy:'复制',copied:'已复制',copyFailed:'复制失败',refreshAll:'刷新所有数据',
    role:'当前对话',roleNormal:'普通对话',roleHub:'工作区中枢',roleChild:'委派子对话',
    normal:'普通工作',hub:'中枢模式',child:'委派子对话',choose:'选择工作方式',
    roleNormalDesc:'直接在本对话工作，不会替换工作区中枢。',roleHubDesc:'每个工作区一个中枢，用来派活和收回执。',
    roleChildDesc:'原生委派产生的子对话，T- 任务与回执由中枢持有。',
    workspace:'工作区',selectWorkspace:'选择工作区',noWorkspaces:'还没有可用的工作区。',
    workspaceHint:'中枢绑定按工作区保存；切换工作区不会改变其他工作区的中枢。',
    noHub:'未指定中枢',hubAssigned:'已绑定中枢',hubShort:'中枢',openHub:'打开中枢',currentHub:'当前对话即中枢',
    noBind:'请先选中该工作区根目录下的普通对话，才能指定它为中枢。',task:'任务',noDelegate:'尚未发现可读取的 Delegate  任务目录。',hubDesc:'每个工作区一个中枢，用来派活和收回执。',
    createHub:'创建首个中枢',bindHere:'设当前对话为中枢',replaceHere:'替换为当前对话',newHub:'新建中枢会话',
    replaceTitle:'替换原中枢？',replaceBody:'原任务和会话会保留，但不再出现在这个中枢的视图中。',
    replacing:'正在替换…',binding:'正在绑定…',creating:'正在创建…',
    hubNone:'未绑定',hubUnavailable:'绑定失效',hubBound:'已绑定 · 请先打开',hubOut:'目录已离开工作区根',hubReady:'可派活',hubBusy:'正在运行',
    status:'状态',kind:'类型',notes:'说明',queued:'排队',running:'进行中',done:'已完成',failed:'失败',cancelled:'已取消',timeout:'超时',interrupted:'中断',statusUnknown:'未知',
    all:'全部',active:'进行中',completed:'已完成',failedFilter:'失败/异常',
    insights:'协作洞察',total:'任务总数',overviewNote:'T- 任务来自原委派记录；普通跨对话任务单独标注，不计入原生 Agent 数量。',dispatchInChatHint:'派活直接在中枢对话里说一句就行，这里只看状态与结果。',
    dispatch:'从中枢派活',dispatchTitle:'派单',taskTitle:'短标题（可不填）',taskTitlePh:'例如：核对 manifest',
    taskText:'任务与预期结果',taskTextPh:'写清要做什么、产物放在哪里、怎样算完成',send:'派活',sending:'正在派活…',
    dispatchHint:'Ctrl + Enter 提交；任务号和回执仍由原 Delegate 插件维护。',chars:'字',
    cannotDispatch:'当前对话不是这个工作区的中枢，不能在这里派活。',openHubFirst:'先打开中枢对话，等它就绪后再派活。',
    hubBusyHint:'中枢正在回复，空闲后再派活。',hubOutHint:'中枢当前目录已离开工作区根，先切回工作区。',hubUnavailableHint:'中枢绑定已失效，请在概览里重新绑定。',
    delegateMissing:'尚未发现可读取的 Delegate  任务目录；派单仍会交给原插件处理。',
    taskList:'任务',noTasks:'这个工作区还没有任务。',noTasksActive:'没有进行中的任务。',noTasksDone:'还没有已完成任务。',noTasksFailed:'没有失败或异常任务。',
    taskCount:'共 {n} 条',refreshTasks:'刷新任务',accepted:'已受理',receipt:'任务回执',noReceipt:'暂未收到回执',
    waitingReceipt:'任务已受理，回执尚未写入。',receiptTruncated:'回执较长，仅显示前 40000 字。',
    messages:'中枢与子对话往来',messagesCount:'往来 {n} 条',noMessages:'暂无已记录的原生消息或完成通知。',noTimeline:'暂时读不到原生往来。',
    childOpen:'打开子对话',created:'创建',finished:'完成',copyId:'复制任务号',
    classificationNative:'原生子对话',classificationWorkspace:'普通跨对话',failedStartup:'启动前失败：尚未创建子对话，检查授权、路由与工作目录。',
    failedExecution:'已创建子对话，执行期间失败：打开子对话查看实际错误。',
    occupancy:'上下文占用',occupancyNone:'当前未读到有效上下文窗口。',occupancyValue:'{p}% · {u} / {w} tok',
    sourceNote:'任务号和回执由原委派插件维护，Nexus 只做有界只读展示。',
    settingsTitle:'Nexus 配置',settingsPref:'显示偏好',showMessages:'默认展开中枢与子对话往来',showMessagesDesc:'只影响当前浏览器，不写入任务记录。',
    plugins:'相关插件',safety:'防崩溃',safetyNote:'由 Safety Guard 管理；用 safety_status 查模式与健康度，真实恢复走离线流程。',
    context:'上下文',contextNote:'通过原生上下文面板查看窗口、用量与会话明细。',
    progress:'进度上报',progressNote:'沿用原进度组件，每会话一份 JSON；Nexus 不重复上报。',
    tokens:'省 Token',tokensNote:'压缩、统计与 save_token_expand 仍由原插件管理。',
    openContext:'打开原生上下文洞察',about:'关于',aboutVersion:'版本',aboutApi:'面板接口',aboutStorage:'Nexus 只写 profile 内的 nexus-hubs.v1.json，不改 package.json、cordis.patch.yml 或上游数据。',
    footerTasks:'跨对话任务',openAll:'查看全部',openPanel:'打开面板',openTasks:'去派活',goOverview:'返回概览',goTasks:'查看任务',
    hubCreated:'已创建并打开中枢。',hubBound:'已把当前对话设为本工作区中枢。',hubCreatedNoOpen:'中枢已创建，但未能自动打开，请从概览打开。',
    dispatchOk:'派活已受理。',taskReplaced:'已替换中枢绑定。',noTaskSelected:'请选择一个任务。',notMember:'当前对话不在这个工作区，只能查看不能绑定。',
    errDelegate:'当前预设不允许面板直接派活。请用标准模式，或在中枢对话内按当前预设调用原有委派工具。',
    errHubChanged:'中枢已变更，请刷新后操作。',errOpenHub:'先打开中枢对话，等它就绪后派活。',errBusy:'中枢正在回复，空闲后再派活。',
    errOutside:'目标不在同一工作区根目录。',errNotRoot:'该对话不在工作区根目录，不能设为中枢。',
    errDelegateRejected:'原生 Delegate 未接受任务，请检查预设、模型和授权。',errTaskGone:'此任务不属于当前中枢，或已不在最新记录内。',
    errAlreadyBound:'这个对话已经绑定到另一个工作区。',errHubExists:'这个工作区已经有中枢。',errWsGone:'工作区已不存在，请刷新。',
    errBadAction:'请求格式不正确，请刷新后重试。',errBadInput:'输入不合法，请检查后重试。',errStore:'中枢绑定文件无法读取或格式不正确。',
    errLimit:'工作区数量超过上限。',errHost:'宿主暂未就绪，请稍后重试。',errTimeout:'请求超时，请稍后重试。',errUnknown:'发生未知错误。',
    msgAssignment:'中枢 → 子对话：初始派单',msgToHub:'子对话 → 中枢',msgToChild:'中枢 → 子对话',msgSettled:'原生完成通知'
  };
  const en={
    title:'Nexus',subtitle:'Workspace hubs and native delegation',overview:'Overview',tasks:'Tasks',settings:'Settings',
    refresh:'Refresh',refreshing:'Refreshing…',updated:'Updated',never:'Not updated yet',stale:'Disconnected · showing last data',
    loading:'Loading…',trouble:'Operation failed',retry:'Retry',close:'Close',cancel:'Cancel',confirm:'Confirm',back:'Back',
    copy:'Copy',copied:'Copied',copyFailed:'Copy failed',refreshAll:'Refresh everything',
    role:'This conversation',roleNormal:'Ordinary conversation',roleHub:'Workspace hub',roleChild:'Delegated session',
    normal:'Normal work',hub:'Hub mode',child:'Delegated session',choose:'Choose how to work',
    roleNormalDesc:'Work directly here without replacing the workspace hub.',roleHubDesc:'One hub per workspace, used to dispatch work and read replies.',
    roleChildDesc:'A native delegated session; its hub owns the T- task and receipt.',
    workspace:'Workspace',selectWorkspace:'Select a workspace',noWorkspaces:'No workspace is available yet.',
    workspaceHint:'Hub bindings are stored per workspace; switching here does not change another workspace hub.',
    noHub:'No hub assigned',hubAssigned:'Hub assigned',hubShort:'Hub',openHub:'Open hub',currentHub:'This conversation is the hub',
    noBind:'Select an ordinary conversation at the workspace root to assign it as the hub.',task:'Task',noDelegate:'No readable Delegate  task directory yet.',hubDesc:'One hub per workspace. Use it to dispatch tasks and read replies.',
    createHub:'Create the first hub',bindHere:'Make this conversation the hub',replaceHere:'Replace with this conversation',newHub:'Create a new hub session',
    replaceTitle:'Replace the previous hub?',replaceBody:'Its tasks and sessions remain, but they leave this hub view.',replacing:'Replacing…',binding:'Binding…',creating:'Creating…',
    hubNone:'Unbound',hubUnavailable:'Binding unavailable',hubBound:'Bound · open the hub first',hubOut:'Directory left the workspace root',hubReady:'Ready to dispatch',hubBusy:'Running',
    status:'Status',kind:'Type',notes:'Notes',queued:'Queued',running:'Running',done:'Completed',failed:'Failed',cancelled:'Cancelled',timeout:'Timed out',interrupted:'Interrupted',statusUnknown:'Unknown',
    all:'All',active:'Active',completed:'Completed',failedFilter:'Failed / abnormal',
    insights:'Collaboration insights',total:'Total tasks',overviewNote:'T- tasks come from the existing Delegate. Ordinary delegated sessions are labeled separately and do not count as native Agents.',dispatchInChatHint:'Dispatch by talking to the hub session. This panel only shows state and results.',
    dispatch:'Dispatch from hub',dispatchTitle:'Dispatch',taskTitle:'Short title (optional)',taskTitlePh:'e.g. Check the manifest',
    taskText:'Work and expected result',taskTextPh:'What to do, where the output goes, and what counts as done',send:'Dispatch',sending:'Dispatching…',
    dispatchHint:'Ctrl + Enter submits. Task IDs and receipts stay owned by the Delegate plugin.',chars:'chars',
    cannotDispatch:'This conversation is not the hub of this workspace, so it cannot dispatch here.',openHubFirst:'Open the hub conversation and wait until it is ready.',
    hubBusyHint:'The hub is replying; dispatch after it is idle.',hubOutHint:'The hub has left the workspace root; switch it back first.',hubUnavailableHint:'The hub binding is unavailable; rebind it on the Overview tab.',
    delegateMissing:'No readable Delegate  task directory yet; dispatch still goes to the original plugin.',
    taskList:'Tasks',noTasks:'No tasks in this workspace yet.',noTasksActive:'No active tasks.',noTasksDone:'No completed tasks yet.',noTasksFailed:'No failed or abnormal tasks.',
    taskCount:'{n} total',refreshTasks:'Refresh tasks',accepted:'Accepted',receipt:'Receipt',noReceipt:'No receipt yet',
    waitingReceipt:'The task is accepted; its receipt has not been written yet.',receiptTruncated:'Receipt is long; only the first 40000 characters are shown.',
    messages:'Parent–child messages',messagesCount:'{n} messages',noMessages:'No native relay or settlement messages recorded.',noTimeline:'Cannot read the native timeline yet.',
    childOpen:'Open child conversation',created:'Created',finished:'Finished',copyId:'Copy task ID',
    classificationNative:'Native delegated session',classificationWorkspace:'Ordinary cross-session task',failedStartup:'Failed before start: no child session was created. Check authorization, routing and the working directory.',
    failedExecution:'The child session was created and then failed: open it for the actual error.',
    occupancy:'Context usage',occupancyNone:'No reliable context window snapshot yet.',occupancyValue:'{p}% · {u} / {w} tok',
    sourceNote:'Task IDs and receipts belong to the original Delegate plugin; Nexus only projects them read-only.',
    settingsTitle:'Nexus settings',settingsPref:'Display preference',showMessages:'Expand parent–child messages by default',showMessagesDesc:'This browser only; it is not written to task records.',
    plugins:'Related plugins',safety:'Safety guard',safetyNote:'Owned by Safety Guard. Use safety_status for mode and health; recovery stays offline.',
    context:'Context',contextNote:'Open the native context panel for window, usage and session details.',
    progress:'Progress reporting',progressNote:'The original progress plugin keeps one JSON per session; Nexus does not write a second report.',
    tokens:'Save Token',tokensNote:'Compression, statistics and save_token_expand stay owned by the original plugin.',
    openContext:'Open native Context Insights',about:'About',aboutVersion:'Version',aboutApi:'Panel API',aboutStorage:'Nexus only writes nexus-hubs.v1.json in the profile; it does not change package.json, cordis.patch.yml or upstream data.',
    footerTasks:'Cross-session tasks',openAll:'View all',openPanel:'Open panel',openTasks:'Dispatch',goOverview:'Back to overview',goTasks:'View tasks',
    hubCreated:'Hub created and opened.',hubBound:'This conversation is now the workspace hub.',hubCreatedNoOpen:'Hub created, but it could not be opened automatically; open it from Overview.',
    dispatchOk:'Dispatch accepted.',taskReplaced:'Hub binding replaced.',noTaskSelected:'Select a task first.',notMember:'This conversation is not in the workspace; it can view but not bind.',
    errDelegate:'This preset does not allow dispatching from the panel. Use the standard preset or call the original delegation tool from the hub.',
    errHubChanged:'The hub changed. Refresh and try again.',errOpenHub:'Open the hub conversation and wait until it is ready.',errBusy:'The hub is replying; dispatch after it is idle.',
    errOutside:'The target is not in the same workspace root.',errNotRoot:'That conversation is not at the workspace root and cannot be the hub.',
    errDelegateRejected:'Native delegation rejected the request. Check the preset, model and permissions.',errTaskGone:'This task is not in the current hub or has left the latest records.',
    errAlreadyBound:'That conversation is already bound to another workspace.',errHubExists:'This workspace already has a hub.',errWsGone:'The workspace no longer exists. Refresh.',
    errBadAction:'The request is malformed. Refresh and try again.',errBadInput:'Some input is invalid. Check it and retry.',errStore:'The hub binding file is unreadable or malformed.',
    errLimit:'Too many workspaces.',errHost:'The host is not ready yet. Try again shortly.',errTimeout:'The request timed out. Try again.',errUnknown:'An unknown error occurred.',
    msgAssignment:'Hub → Child: initial assignment',msgToHub:'Child → Hub',msgToChild:'Hub → Child',msgSettled:'Native completion notice'
  };
  Object.assign(zh,{reviewOnly:'独立只读审查单',reviewUnverified:'审核状态不可核实',reviewMechanical:'机械阶段例外，未跨审',reviewLegacy:'历史计划，无跨审证明',reviewPending:'尚未完成跨家族审核',reviewNotAccepted:'已完成跨家族审核，阶段未验收',reviewAccepted:'跨家族审核完成，阶段已验收'});
  Object.assign(en,{reviewOnly:'Independent read-only reviewer',reviewUnverified:'Review status unverified',reviewMechanical:'Mechanical exception · not cross-reviewed',reviewLegacy:'Legacy plan · no cross-review evidence',reviewPending:'Cross-family review not completed',reviewNotAccepted:'Cross-family review completed · stage not accepted',reviewAccepted:'Cross-family review completed · stage accepted'});
  Object.assign(zh,{uncertain:'待核对 · 不可重派',goal:'任务目标',targetLabel:'目标会话',newSession:'新建专用对话',unknownValue:'未记录',routeLabel:'派单模型',actualRoute:'首步实用模型',effortLabel:'推理等级（可选）',inheritRoute:'继承 / 委派默认',routeHint:'新建优先使用配置的委派默认模型，否则继承中枢；定向沿用目标当前模型。显式路由仍须通过授权。',effortHint:'Auto（交给模型）',planHint:'需审核的工作用中枢对话中的 hub_plan：先取得产出，再派独立只读审查员，按实用模型和已处理意见验收。面板普通派单不自动获得审核。',expectedLabel:'预期交付',retryTitle:'按原单重派',retryWarning:'原任务可能已经写文件或有其它副作用。核对目标和模型后，才按原任务号重新鉴权派发；不会更换目标。',cancelTask:'请求取消任务',cancelWarning:'只撤回或停止本单；不能证明归属时会保留待核对状态。',reconcile:'核对执行结果',cancelAck:'已提交取消请求；以最新状态为准。',checkedAck:'已核对，以最新任务状态为准。',legacyHint:'此记录不可安全重派；请先核实已有结果。',changedHint:'任务已变化或当前状态不支持此操作，请刷新。',failedReason:'失败原因',checkReceipt:'打开回执',sourceNote:'任务和回执来自委派存储；操作交由中枢当前可用的原生工具授权执行。',dispatchInChatHint:'可从「派活」指定模型和目标，也可直接在中枢对话派单。',dispatchHint:'派单受理不等于完成；在回执中查看实际状态和失败原因。'});
  Object.assign(en,{uncertain:'Uncertain · retry locked',goal:'Task objective',targetLabel:'Destination',newSession:'New dedicated session',unknownValue:'Not recorded',routeLabel:'Requested model',actualRoute:'Observed first-step model',effortLabel:'Reasoning effort (optional)',inheritRoute:'Inherit / delegate default',routeHint:'New tasks use the delegate default, then the hub selection. Existing targets keep their model. Explicit routes require authorization.',effortHint:'Auto (model default)',planHint:'For reviewed work, use hub_plan: obtain the deliverable, request a fresh read-only review, then resolve findings. A standalone task has no automatic sign-off.',expectedLabel:'Expected result',retryTitle:'Retry original task',retryWarning:'The previous attempt may have produced side effects. Confirm the destination and model before authorizing a new attempt.',cancelTask:'Request cancellation',cancelWarning:'Only this task is withdrawn or stopped. Ambiguous ownership stays locked for review.',reconcile:'Check execution',cancelAck:'Cancellation requested. Check the latest task state.',checkedAck:'Checked; see the latest task state.',legacyHint:'This record cannot be safely replayed. Check previous results first.',changedHint:'The task changed or the action is not available; refresh first.',failedReason:'Failure reason',checkReceipt:'Open receipt',sourceNote:'Records come from the delegate store. Actions use the hub’s authorized tools.',dispatchInChatHint:'Select Dispatch to choose a model and target, or dispatch from the hub conversation.',dispatchHint:'Acceptance is not completion. Open a receipt for the final state and failure reason.'});
  const COPY={en,zh};
  const ROUTES={'openai-codex/gpt-6.2-sol':'GPT Sol','openai-codex/gpt-6.2-astra':'GPT Astra','deepseek-official/deepseek-flash':'DeepSeek Flash · API Key'};
  const describeRoute=r=>r?`${r.provider}/${r.model}${r.reasoningEffort?' · '+r.reasoningEffort:''}`:'';
  const ERROR_KEY={
    'delegate-not-visible':'errDelegate','hub-changed':'errHubChanged','open-hub-first':'errOpenHub','hub-busy':'errBusy',
    'outside-workspace':'errOutside','not-workspace-root':'errNotRoot','native-delegate-rejected':'errDelegateRejected',
    'task-not-found':'errTaskGone','hub-already-bound':'errAlreadyBound','hub-exists':'errHubExists','workspace-not-found':'errWsGone',
    'invalid-action':'errBadAction','invalid-query':'errBadAction','invalid-json':'errBadAction','json-required':'errBadAction','too-large':'errBadAction','invalid-id':'errBadInput','invalid-task':'errBadInput',
    'unsafe-record':'errStore','large-record':'errStore','invalid-hub-store':'errStore','too-many-workspaces':'errLimit','workspace-unavailable':'errHost',
    'session-query-unavailable':'errHost','session-controller-unavailable':'errHost','nexus-unavailable':'errHost','timeout':'errTimeout'
  };
  ERROR_KEY['task-not-actionable']=ERROR_KEY['task-changed']='changedHint';
  const STATUS_KEY={queued:'queued',running:'running',uncertain:'uncertain',done:'done',failed:'failed',cancelled:'cancelled',timeout:'timeout',interrupted:'interrupted'};
  const STATUS_TONE={queued:'neutral',running:'info',uncertain:'warn',done:'success',failed:'danger',cancelled:'muted',timeout:'warn',interrupted:'warn'};
  const HUB_KEY={none:'hubNone',unavailable:'hubUnavailable',bound:'hubBound',outOfDirectory:'hubOut',ready:'hubReady',busy:'hubBusy'};
  const HUB_TONE={none:'muted',unavailable:'danger',bound:'info',outOfDirectory:'warn',ready:'success',busy:'warn'};
  const css=`
.nx{--nx-line:var(--dsw-alias-border-l1);--nx-line-2:var(--dsw-alias-border-l2);--nx-muted:var(--dsw-alias-label-secondary);--nx-faint:var(--dsw-alias-label-tertiary);--nx-surface:var(--dsw-alias-bg-layer-1);--nx-soft:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;text-align:start}
.nx *{box-sizing:border-box}.nx p,.nx h2,.nx h3,.nx h4,.nx ul,.nx ol{margin:0}.nx h2,.nx h3{font-weight:650}
.nxPanel{display:flex;flex-direction:column;height:100%;min-height:0;overflow:auto;overflow-x:hidden;padding:14px 14px 20px;gap:11px;container-type:inline-size;width:100%;max-width:100%;min-width:0;flex:1 1 auto}
.nxPanel>*{min-width:0;max-width:100%;flex-shrink:0}.nxTaskMeta,.nxTaskFailure,.nxBanner,.nxConfirm,.nxToast{overflow-wrap:anywhere}.nxTaskFailure{color:var(--dsw-alias-state-error-primary);font-size:11px}.nxTab{overflow:hidden;text-overflow:ellipsis}
.nxDock{padding:8px 10px;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-md);background:var(--nx-soft);display:flex;flex-direction:column;gap:8px}
.nxFooter{display:flex;flex-direction:column;gap:6px}
.nxHead{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.nxBrand{display:flex;align-items:center;gap:9px;min-width:0}
.nxMark{display:inline-flex;align-items:center;justify-content:center;width:27px;height:27px;flex:none;border:1px solid var(--nx-line-2);border-radius:var(--dsw-radius-sm);background:var(--nx-surface);color:var(--dsw-alias-brand-primary);font-weight:700;font-size:13px}
.nxTitle{font-size:15px;font-weight:650;letter-spacing:-.01em;white-space:nowrap}
.nxSub{font-size:11.5px;color:var(--nx-faint);margin-top:1px}
.nxTools{display:flex;align-items:center;gap:2px;flex:none}
.nxIconBtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:6px;color:var(--nx-muted);background:transparent;border:0;border-radius:var(--dsw-radius-sm);cursor:pointer}
.nxIconBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.nxIconBtn:disabled{opacity:.5;cursor:default}
.nxTabs{display:flex;gap:2px;padding:2px;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-sm);background:var(--nx-soft);min-width:0;max-width:100%}
.nxTab{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:0;padding:5px 6px;font:inherit;font-size:12px;color:var(--nx-muted);background:transparent;border:1px solid transparent;border-radius:6px;cursor:pointer;white-space:nowrap}
.nxTab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.nxTab[aria-selected=true]{color:var(--dsw-alias-label-primary);background:var(--nx-surface);border-color:var(--nx-line-2);font-weight:600}
.nxTabCount{display:inline-flex;min-width:17px;height:17px;padding:0 4px;align-items:center;justify-content:center;border-radius:999px;background:var(--dsw-alias-interactive-bg-active);font-size:10px;font-weight:650;font-variant-numeric:tabular-nums}
.nxCard{display:flex;flex-direction:column;gap:9px;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-md);padding:11px 12px;background:var(--nx-surface);min-width:0}
.nxCardHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.nxCardHead h3{font-size:11.5px;letter-spacing:.03em;color:var(--nx-muted);font-weight:650}
.nxRow{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.nxGrow{flex:1 1 auto;min-width:0}
.nxMuted{color:var(--nx-muted);font-size:12px}
.nxFaint{color:var(--nx-faint);font-size:11px}
.nxNote{color:var(--nx-faint);font-size:11px;line-height:1.45}
.nxHint{color:var(--nx-muted);font-size:12px}
.nxField{display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:var(--nx-muted);min-width:0}
.nxField>span{font-weight:600;letter-spacing:.02em}
.nx select,.nx input:not([type=checkbox]),.nx textarea{width:100%;font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--nx-line-2);border-radius:var(--dsw-radius-sm);padding:6px 8px}
.nx textarea{resize:vertical;min-height:74px;line-height:1.5}
.nx select:focus-visible,.nx input:focus-visible,.nx textarea:focus-visible,.nx button:focus-visible,.nx summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.nx input:not([type=checkbox])::placeholder,.nx textarea::placeholder{color:var(--nx-faint)}
.nxBtn{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:27px;padding:4px 10px;font:inherit;font-size:12px;font-weight:550;line-height:1.2;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--nx-line-2);border-radius:var(--dsw-radius-sm);cursor:pointer;white-space:nowrap;max-width:100%}
.nxBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.nxBtn:disabled{opacity:.5;cursor:not-allowed}
.nxBtnPrimary{color:var(--dsw-alias-label-primary-foreground);background:var(--dsw-alias-button-primary-fill);border-color:transparent}
.nxBtnPrimary:hover{background:var(--dsw-alias-button-primary-hover)}
.nxBtnQuiet{border-color:transparent;color:var(--nx-muted);padding-inline:6px}
.nxBtnQuiet:hover{color:var(--dsw-alias-label-primary)}
.nxBtnXs{min-height:22px;font-size:11px;padding:2px 7px}
.nxBtnWide{width:100%}
.nxPill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:1px 7px;border-radius:999px;border:1px solid var(--nx-line-2);font-size:10.5px;font-weight:600;white-space:nowrap;color:var(--nx-muted)}
.nxPill[data-tone=info]{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent)}
.nxPill[data-tone=success]{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}
.nxPill[data-tone=warn]{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent)}
.nxPill[data-tone=danger]{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.nxPill[data-tone=muted]{color:var(--nx-faint)}
.nxDot{width:7px;height:7px;flex:none;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.nxDot[data-tone=info]{background:var(--dsw-alias-state-business-primary)}
.nxDot[data-tone=success]{background:var(--dsw-alias-state-success-primary)}
.nxDot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary)}
.nxDot[data-tone=danger]{background:var(--dsw-alias-state-error-primary)}
.nxDot[data-tone=muted]{background:var(--nx-faint)}
.nxSeg{display:flex;gap:2px;padding:2px;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-sm);background:var(--nx-soft)}
.nxSegBtn{flex:1;padding:4px 7px;font:inherit;font-size:11.5px;color:var(--nx-muted);background:transparent;border:1px solid transparent;border-radius:6px;cursor:pointer;white-space:nowrap}
.nxSegBtn:hover{color:var(--dsw-alias-label-primary)}
.nxSegBtn[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--nx-surface);border-color:var(--nx-line-2);font-weight:650}
.nxStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.nxStat{display:flex;flex-direction:column;gap:1px;padding:6px 7px;text-align:start;font:inherit;color:inherit;background:transparent;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-sm);cursor:pointer;min-width:0}
.nxStat:hover{background:var(--dsw-alias-interactive-bg-hover)}
.nxStat b{font-size:17px;line-height:1.15;font-variant-numeric:tabular-nums}
.nxStat span{font-size:10px;color:var(--nx-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nxStat[data-tone=info] b{color:var(--dsw-alias-state-business-primary)}
.nxStat[data-tone=success] b{color:var(--dsw-alias-state-success-primary)}
.nxStat[data-tone=danger] b{color:var(--dsw-alias-state-error-primary)}
.nxList{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.nxTaskRow{display:grid;grid-template-columns:7px minmax(0,1fr) auto;align-items:start;gap:8px;width:100%;padding:8px 5px;text-align:start;font:inherit;color:inherit;background:transparent;border:0;border-top:1px solid var(--nx-line);cursor:pointer;min-width:0}
.nxTaskRow:first-child{border-top:0}
.nxTaskRow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.nxTaskRow[aria-current=true]{background:var(--dsw-alias-interactive-bg-active)}
.nxTaskMain{display:flex;flex-direction:column;gap:1px;min-width:0}
.nxTaskTitle{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nxTaskMeta{display:flex;gap:7px;flex-wrap:wrap;font-size:10.5px;color:var(--nx-faint)}
.nxFilters{display:flex;gap:3px;flex-wrap:wrap}
.nxFilter{padding:3px 7px;font:inherit;font-size:11px;color:var(--nx-muted);background:transparent;border:1px solid transparent;border-radius:999px;cursor:pointer}
.nxFilter:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.nxFilter[aria-pressed=true]{color:var(--dsw-alias-label-primary);border-color:var(--nx-line-2);background:var(--nx-soft);font-weight:600}
.nxPre{margin:0;padding:8px 9px;border:1px solid var(--nx-line);border-radius:var(--dsw-radius-sm);background:var(--nx-soft);font:inherit;font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;max-height:300px;overflow:auto}
.nxMetaGrid{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 9px;font-size:11.5px}
.nxMetaGrid{margin:0}.nxMetaGrid dt{color:var(--nx-faint)}.nxMetaGrid dd.nxGoal{white-space:pre-wrap;max-height:8em;overflow:auto}
.nxMetaGrid dd{margin:0;overflow-wrap:anywhere}
.nxBar{height:6px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}
.nxBarFill{height:100%;border-radius:inherit;background:var(--dsw-alias-state-business-primary)}
.nxMsgs{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.nxMsg{padding:2px 0 2px 9px;border-inline-start:2px solid var(--nx-line-2);min-width:0}
.nxMsg[data-kind=toHub]{border-inline-start-color:var(--dsw-alias-state-business-primary)}
.nxMsg[data-kind=toChild]{border-inline-start-color:var(--dsw-alias-state-warn-primary)}
.nxMsg[data-kind=settled]{border-inline-start-color:var(--dsw-alias-state-success-primary)}
.nxMsgHead{display:flex;gap:7px;align-items:baseline;flex-wrap:wrap;font-size:10.5px;color:var(--nx-faint)}
.nxMsgKind{font-size:11px;font-weight:600;color:var(--nx-muted)}
.nxGap{margin:6px 0 0}.nxEmptyDispatch{margin:2px 0 0}
      .nxBanner{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:var(--dsw-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px}
.nxBanner[data-tone=warn]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent)}
.nxToast{padding:6px 9px;border-radius:var(--dsw-radius-sm);border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);color:var(--dsw-alias-state-success-primary);font-size:12px;display:flex;align-items:center;gap:6px}
.nxEmpty{display:flex;flex-direction:column;align-items:center;gap:7px;padding:16px 12px;border:1px dashed var(--nx-line-2);border-radius:var(--dsw-radius-md);text-align:center;color:var(--nx-faint);font-size:12px}
.nxEmpty strong{color:var(--nx-muted);font-size:12px}
.nxConfirm{padding:9px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);border-radius:var(--dsw-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);display:flex;flex-direction:column;gap:6px}
.nxSkeleton{height:11px;border-radius:6px;background:var(--dsw-alias-interactive-bg-active);animation:nxPulse 1.4s ease-in-out infinite}
.nxSkeletonWrap{display:flex;flex-direction:column;gap:7px;padding:4px 0}
@keyframes nxPulse{50%{opacity:.45}}
.nxSpin{width:12px;height:12px;flex:none;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--nx-muted);border-radius:50%;animation:nxSpin .8s linear infinite}
@keyframes nxSpin{to{transform:rotate(360deg)}}
.nxDetails summary{display:flex;align-items:center;gap:6px;cursor:pointer;font-size:11.5px;color:var(--nx-muted);list-style:none}
.nxDetails summary::-webkit-details-marker{display:none}
.nxDetails summary::before{content:'›';display:inline-block;transform:rotate(0);transition:transform .15s}
.nxDetails[open] summary::before{transform:rotate(90deg)}
.nxWide{width:100%}
.nxFooter .nxTaskRow{padding-block:6px}
.nxHeaderLink{display:inline-flex;align-items:center;gap:3px}
@container (max-width:360px){.nxStats{grid-template-columns:repeat(2,minmax(0,1fr))}.nxMetaGrid{grid-template-columns:1fr}.nxMetaGrid dt{margin-top:4px}}
@media (prefers-reduced-motion:reduce){.nx *{animation:none!important;transition:none!important}}
`;
  let busState={view:'overview',task:'',session:''};
  const busListeners=new Set();
  const bus={
    get:()=>busState,
    set(view,task='',session=''){const nextTask=view==='tasks'?task:'';if(busState.view===view&&busState.task===nextTask&&busState.session===session)return;busState={view,task:nextTask,session};for(const fn of [...busListeners]){try{fn();}catch{}}},
    subscribe(fn){busListeners.add(fn);return()=>{busListeners.delete(fn);};}
  };
  const zhUi=()=>{try{return (document.documentElement.lang||'').toLowerCase().startsWith('zh');}catch{return true;}};
  const shortId=id=>typeof id==='string'&&id.length>18?`${id.slice(0,12)}…${id.slice(-4)}`:String(id||'');
  const fmtClock=ts=>{const n=typeof ts==='number'?ts:Date.parse(ts);if(!Number.isFinite(n))return '';try{return new Date(n).toLocaleTimeString(zhUi()?'zh-CN':'en-US',{hour12:false});}catch{return '';}};
  const fmtAgo=ts=>{const n=Date.parse(ts);if(!Number.isFinite(n))return '';const d=Date.now()-n;if(d<60000)return zhUi()?'刚刚':'just now';if(d<3600000)return `${Math.floor(d/60000)} ${zhUi()?'分钟前':'m ago'}`;if(d<86400000)return `${Math.floor(d/3600000)} ${zhUi()?'小时前':'h ago'}`;try{return new Date(n).toLocaleDateString(zhUi()?'zh-CN':'en-US',{month:'short',day:'numeric'});}catch{return '';}};
  const fmtNum=n=>Number.isFinite(Number(n))?new Intl.NumberFormat(zhUi()?'zh-CN':'en-US').format(Number(n)):'0';
  const fmtTokens=n=>{const v=Number(n)||0;if(Math.abs(v)>=1e6)return `${(v/1e6).toFixed(1)}M`;if(Math.abs(v)>=1e3)return `${(v/1e3).toFixed(1)}k`;return String(Math.round(v));};
  const readPref=(key,fallback)=>{try{const v=localStorage.getItem(key);return v===null?fallback:v;}catch{return fallback;}};
  const writePref=(key,value)=>{try{localStorage.setItem(key,value);}catch{}};
  async function remote(params={},data,signal){
    if(data)throw new Error('use-session-command');
    const url=API+'?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!=null));
    const init={credentials:'same-origin',cache:'no-store',signal};
    const r=await fetch(url,init);
    let body=null;try{body=await r.json();}catch{}
    if(!r.ok||body?.ok===false)throw new Error(body?.detail||body?.error||'nexus-unavailable');
    return body;
  }
  function usePoll(load,enabled,interval,deps,key){
    const [state,setState]=useState({data:null,error:'',at:0,loading:true,pending:false,key:null});
    const [revision,setRevision]=useState(0);
    const loadRef=useRef(load);loadRef.current=load;
    const resetKey=key||'';
    useEffect(()=>{
      if(!enabled){setState(s=>({...s,data:null,key:null,loading:false,pending:false}));return;}
      let stopped=false,ac=null,timer=null;
      const clear=()=>{if(timer){clearTimeout(timer);timer=null;}};
      const schedule=ms=>{clear();if(!stopped)timer=setTimeout(run,ms);};
      const run=async()=>{
        if(stopped)return;
        if(typeof document!=='undefined'&&document.visibilityState==='hidden'){schedule(2000);return;}
        ac=new AbortController();
        try{const data=await loadRef.current(ac.signal);if(!stopped)setState({data,error:'',at:Date.now(),loading:false,pending:false,key:resetKey});}
        catch(e){if(!stopped&&e&&e.name!=='AbortError')setState(s=>({...s,data:null,error:e.message||String(e),loading:false,pending:false,key:resetKey}));}
        finally{if(!stopped)schedule(interval);}
      };
      const onVisible=()=>{if(typeof document!=='undefined'&&document.visibilityState==='visible'){clear();run();}};
      if(typeof document!=='undefined')document.addEventListener('visibilitychange',onVisible);
      setState(s=>s.key===resetKey&&s.data?{...s,loading:false,error:''}:{...s,loading:true,pending:s.pending,error:''});
      run();
      return()=>{stopped=true;clear();if(ac)ac.abort();if(typeof document!=='undefined')document.removeEventListener('visibilitychange',onVisible);};
    },[enabled,interval,revision,resetKey,...deps]);
    return [state,()=>{setState(s=>({...s,pending:true}));setRevision(x=>x+1);}];
  }
  async function bounded(fn,ms=20000){const ac=new AbortController();const timer=setTimeout(()=>ac.abort(),ms);try{return await fn(ac.signal);}catch(e){if(e&&e.name==='AbortError')throw new Error('timeout');throw e;}finally{clearTimeout(timer);}}
  function apply(ctx){
    ctx.locale.register(NS,COPY);
    const t=ctx.locale.bind(NS);
    function useWords(){useSyncExternalStore(f=>ctx.locale.subscribe(f),()=>ctx.locale.getSnapshot());}
    const modeListeners=new Set();let commandService;
    ctx.inject?.(['remote','remote.commands'],inner=>{const c=inner.remote.commands;commandService=c;inner.effect?.(()=>()=>{if(commandService===c)commandService=null;});});
    const label=(zh,en)=>zhUi()?zh:en;
    const sessionTitle=m=>m?.pending?label('本会话：等待切换','Session: change pending'):m?.enabled?label('本会话：Nexus 模式','Session: Nexus'):label('本会话：普通模式','Session: ordinary');
    async function command(sid,payload){
      if(!sid||!commandService?.execute)throw new Error(label('宿主人类命令不可用；未执行操作。','Host commands unavailable; nothing was changed.'));
      const line=payload.op==='mode'?`/nexus-mode-ui ${payload.mode==='nexus'?'on':'off'} ${payload.revision}`:'/nexus-panel '+JSON.stringify(payload);
      const r=await commandService.execute(sid,line,[]);
      if(!r?.ok)throw new Error(r?.error?.message||'command-unavailable');
      const result=r.value?.result;let body;try{body=JSON.parse(result?.text||'');}catch{}
      if(result?.kind!=='success'||!body)throw new Error(body?.detail||body?.error||result?.text||'command-unavailable');
      return body;
    }
    const errText=code=>{const key=ERROR_KEY[code];return key?t(key):(code?String(code):t('errUnknown'));};
    const statusLabel=status=>t(STATUS_KEY[status]||'statusUnknown');
    const statusTone=status=>STATUS_TONE[status]||'neutral';
    const hubLabel=state=>t(HUB_KEY[state]||'hubNone');
    const hubTone=state=>HUB_TONE[state]||'muted';
    const openSession=id=>{if(!id)return false;try{ctx.uiWorkspace.openSession(id);return true;}catch{return false;}};
    const openPanel=(view='overview',task='',session='')=>{bus.set(view,task,session);try{ctx.sidebarRight.openTab(KIND);}catch{}};
    const contextAvailable=()=>{try{return ctx.slots.entriesOfSlot('sidebar.panellist').some(e=>e&&e.options&&e.options.id==='dsh-context');}catch{return false;}};
    const openContext=()=>{try{ctx.layout.selectPanel('dsh-context');}catch{}};
    const openChild=(task,hub)=>{
      if(!task||!task.child)return false;
      if(task.classification==='native'){
        try{ctx.sidebarRight.openResource('dsh-resource://subagentchat/session/'+encodeURIComponent(task.child)+'?parent='+encodeURIComponent(hub)+'&mode=continuable');return true;}catch{}
      }
      return openSession(task.child);
    };
    function Icon({name,size=14}){
      const common={width:size,height:size,viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.5,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':'true',focusable:'false'};
      if(name==='refresh')return h('svg',common,h('path',{d:'M13.5 8a5.5 5.5 0 1 1-1.6-3.9'}),h('path',{d:'M13.5 2.5V6h-3.5'}));
      if(name==='back')return h('svg',common,h('path',{d:'M9.5 3.5 5 8l4.5 4.5'}));
      if(name==='chevron')return h('svg',common,h('path',{d:'M6 3.5 10.5 8 6 12.5'}));
      if(name==='copy')return h('svg',common,h('rect',{x:5.5,y:5.5,width:7,height:7,rx:1.5}),h('path',{d:'M10.5 5.5v-2a1 1 0 0 0-1-1h-5a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h2'}));
      if(name==='open')return h('svg',common,h('path',{d:'M9 3.5h3.5V7'}),h('path',{d:'M12.5 3.5 7 9'}),h('path',{d:'M12 9.5v2a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2'}));
      if(name==='check')return h('svg',common,h('path',{d:'m3 8.5 3 3 7-7'}));
      if(name==='alert')return h('svg',common,h('path',{d:'M8 2.5 14 13H2Z'}),h('path',{d:'M8 6.5v3'}),h('path',{d:'M8 11.5h.01'}));
      if(name==='settings')return h('svg',common,h('path',{d:'M3 5h10M3 8h10M3 11h10'}),h('circle',{cx:6,cy:5,r:1.2,fill:'currentColor',stroke:'none'}),h('circle',{cx:10,cy:8,r:1.2,fill:'currentColor',stroke:'none'}),h('circle',{cx:5,cy:11,r:1.2,fill:'currentColor',stroke:'none'}));
      return h('svg',common,h('circle',{cx:8,cy:8,r:5}));
    }
    function Btn({children,onClick,kind='ghost',xs=false,wide=false,disabled=false,title,ariaLabel,type='button'}){
      return h('button',{type,className:'nxBtn'+(kind==='primary'?' nxBtnPrimary':'')+(kind==='quiet'?' nxBtnQuiet':'')+(xs?' nxBtnXs':'')+(wide?' nxBtnWide':''),onClick:disabled?undefined:onClick,disabled,title,'aria-label':ariaLabel},children);
    }
    function Pill({tone='neutral',children,title}){return h('span',{className:'nxPill','data-tone':tone,title},children);}
    function Dot({tone='neutral'}){return h('span',{className:'nxDot','data-tone':tone,'aria-hidden':'true'});}
    function StatusPill({status}){return h(Pill,{tone:statusTone(status)},statusLabel(status));}
    function HubPill({state}){return h(Pill,{tone:hubTone(state)},hubLabel(state));}
    function Card({title,extra,children}){return h('section',{className:'nxCard'},title?h('div',{className:'nxCardHead'},h('h3',null,title),extra||null):null,children);}
    function Empty({title,body,action}){return h('div',{className:'nxEmpty'},title?h('strong',null,title):null,body?h('span',null,body):null,action||null);}
    function Spinner(){return h('span',{className:'nxSpin','aria-hidden':'true'});}
    function Skeleton({rows=3}){return h('div',{className:'nxSkeletonWrap','aria-hidden':'true'},...Array.from({length:rows},(_,i)=>h('div',{key:i,className:'nxSkeleton',style:{width:`${[86,64,74,52][i%4]}%`}})));}
    function Banner({code,onRetry,retryLabel='retry',tone='error'}){
      return h('div',{className:'nxBanner','data-tone':tone,role:'alert'},h('span',null,errText(code)),onRetry?h('div',{className:'nxRow'},h(Btn,{xs:true,onClick:onRetry},t(retryLabel))):null);
    }
    function CopyBtn({text}){
      const [ok,setOk]=useState(false);const timer=useRef(null);
      useEffect(()=>()=>{if(timer.current)clearTimeout(timer.current);},[]);
      const copy=async()=>{try{await navigator.clipboard.writeText(text);setOk(true);if(timer.current)clearTimeout(timer.current);timer.current=setTimeout(()=>setOk(false),1600);}catch{setOk(false);}};
      return h(Btn,{xs:true,kind:'quiet',onClick:copy,title:t('copyId'),ariaLabel:t('copyId')},h(Icon,{name:ok?'check':'copy',size:12}),ok?t('copied'):t('copy'));
    }
    function useToast(){
      const [toast,setToast]=useState(null);const timer=useRef(null);
      useEffect(()=>()=>{if(timer.current)clearTimeout(timer.current);},[]);
      const show=(text,tone='success')=>{setToast({text,tone});if(timer.current)clearTimeout(timer.current);timer.current=setTimeout(()=>setToast(null),4200);};
      return [toast,show];
    }
    function Toast({toast}){return toast?h('div',{className:'nxToast',role:'status','aria-live':'polite'},h(Icon,{name:toast.tone==='success'?'check':'alert',size:13}),h('span',null,toast.text)):null;}
    function ReviewInfo({task}){
      const g=task.reviewGate;if(!task.reviewOnly&&!g)return null;
      const word=!g?'reviewUnverified':g.policy==='mechanical'?'reviewMechanical':g.policy!=='cross'?'reviewLegacy':g.crossFamilyCompleted?(g.accepted?'reviewAccepted':'reviewNotAccepted'):'reviewPending';
      return h('p',{className:'nxHint','data-review':word},task.reviewOnly?t('reviewOnly')+' · ':'',g?.stage?g.stage+' · ':'',t(word));
    }
    function TaskRow({row,onClick,selected}){
      return h('button',{type:'button',className:'nxTaskRow','aria-current':selected?'true':undefined,onClick},
        h(Dot,{tone:statusTone(row.status)}),
        h('span',{className:'nxTaskMain'},h('span',{className:'nxTaskTitle',title:row.title||row.id},row.title||row.id),h('span',{className:'nxTaskTitle'},row.text||''),h('span',{className:'nxTaskMeta'},h('span',null,row.target||t(row.delivery==='new'?'newSession':'unknownValue')),h('span',null,describeRoute(row.actualRoute||row.requestedRoute)||t('unknownValue')),h('span',null,fmtAgo(row.createdAt))),row.failure?h('span',{className:'nxTaskFailure'},row.failure):null),
        h(StatusPill,{status:row.status}));
    }
    function useOverview(sid,enabled,details=false){
      const [revision,setRevision]=useState(0);
      useEffect(()=>{const f=id=>{if(id===sid)setRevision(n=>n+1);};modeListeners.add(f);return ()=>modeListeners.delete(f);},[sid]);
      return usePoll(signal=>remote({session:sid,details:details?'1':undefined},null,signal),enabled&&!!sid,9000,[sid,revision,details],sid||'');
    }
    function SessionHealth({sid}){
      const [sample,setSample]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
      const check=async()=>{if(busy)return;setBusy(true);setError('');setSample(null);try{const v=await command(sid,{op:'session-health'});if(v.sessionId!==sid)throw new Error('session-mismatch');setSample(v);}catch(e){setError(e.message);}finally{setBusy(false);}};
      const status=sample?.status;
      return h('div',{'data-nx-monitor':'ledger'},h(Btn,{xs:true,onClick:check,disabled:busy||!commandService?.execute},label('检查本会话账本','Check this session’s ledger')),
        sample?h('p',{className:'nxNote',role:'status'},status==='degraded'?label('账本投影可能失步。请查看原任务确认执行状态；这不影响会话开关。','Ledger projection may be stale. Check the original task; session mode is unaffected.'):status==='no-recent-failure'?label('未发现近期账本写入失败；任务结果以原任务为准。','No recent ledger write failures. The original task remains authoritative.'):label('账本健康状态尚未核实。','Ledger health is unknown.'),' · '+sample.checkedAt):null,
        sample?h('p',{className:'nxNote'},`${label('任务 / 活跃 / 未决','Tasks / active / uncertain')}: ${sample.tasks??'—'} / ${sample.active??'—'} / ${sample.uncertain??'—'}`):null,
        error?h(Banner,{code:error}):null,h('p',{className:'nxNote'},label('查看本会话诊断、目录与失败原因：在本会话输入 /nexus status。','For this session’s diagnostics, directories and failure details, enter /nexus status here.')));
    }
    function ModeControl({sid,mode,compact=false}){
      const [confirm,setConfirm]=useState(null),[busy,setBusy]=useState(false),[receipt,setReceipt]=useState(''),[error,setError]=useState('');
      const active=mode?.requested==='nexus',target=active?'normal':'nexus',button=active?label('退回普通模式','Return to ordinary'):label('开启 Nexus','Enable Nexus');
      // No mode file is normal for a fresh conversation; only the authoritative command decides whether a write is admissible.
      const ready=Number.isSafeInteger(mode?.revision)&&(active||mode.globalEnabled===true)&&!!commandService?.execute;
      const change=async()=>{if(!ready||busy||confirm!==mode.revision)return;setConfirm(null);setBusy(true);setError('');try{const r=await command(sid,{op:'mode',mode:target,revision:mode.revision,confirm:true});if(r.sessionId!==sid)throw new Error('session-mismatch');setReceipt(`${shortId(sid)} · UI · ${target==='nexus'?'Nexus':label('普通模式','ordinary')} · ${r.pending?label('等待当前步骤结束','pending boundary'):label('后续步骤生效','applies to subsequent steps')}`);}catch(e){setError(e.message);}finally{setBusy(false);for(const f of modeListeners)f(sid);}};
      return h('section',{className:compact?'nxDock':'nxCard','data-nx-mode':mode?.mode||'normal'},h('div',{className:'nxRow'},h('strong',{className:'nxGrow'},sessionTitle(mode)),h(Btn,{xs:true,onClick:()=>{setConfirm(mode.revision);setError('');},disabled:busy||!ready},button)),
        !compact?h('p',{className:'nxNote'},label('全局总闸只表示允许，不会替任何会话开启。','The global gate permits opt-in; it never enables sessions.')):null,
        mode?.globalEnabled===false?h('p',{className:'nxHint'},label('全局总闸已关闭，无法开启。','The global gate is off.')):null,
        mode?.warning||!mode?h('p',{className:'nxHint'},mode?.warning||label('状态未核实：按普通模式，不执行写操作。','State unverified: ordinary mode, no writes.')):null,
        !commandService?.execute?h('p',{className:'nxNote'},label('命令服务不可用；请在本会话使用 /nexus。','Commands unavailable here; use /nexus in this session.')):null,
        !compact&&mode?h('details',{className:'nxDetails'},h('summary',null,label('会话状态与诊断','Session details')),h('p',{className:'nxNote'},sid+' · '+(mode.source||label('默认','default'))+' · '+(mode.changedAt||'—')),h(SessionHealth,{key:sid,sid})):null,
        ready&&confirm===mode.revision?h('div',{className:'nxConfirm',role:'alertdialog','aria-label':button},h('p',null,active?label('只关闭本会话。活动任务可能需要先收尾；已发消息和已产生的文件不会撤回。','Only this session changes. Work may need to settle. Previously sent messages and files remain.'):label('只允许本会话从后续步骤使用 Nexus；不补写过去。随时可退回普通模式。','Enable Nexus for future steps in this session only; no history backfill. You can turn it off.')),h('div',{className:'nxRow'},h(Btn,{xs:true,kind:'primary',onClick:change},t('confirm')),h(Btn,{xs:true,onClick:()=>setConfirm(null)},t('back')))):null,
        error?h(Banner,{code:error}):null,receipt?h('p',{role:'status',className:'nxNote'},receipt):null);
    }
    function BudgetView({data:p,child=false}){
      const num=n=>Number.isFinite(n)?fmtNum(n)+' tok':'—';
      const source=p?.windowSource==='runtime'?label('宿主实测','Host runtime'):p?.windowSource==='provider-preset'?label('provider 预设 · 估算窗口','Provider preset · estimated'):p?.windowSource==='fallback'?label('保守兜底 · 估算窗口','Conservative fallback · estimated'):'—';
      const pct=Number.isFinite(p?.percent)&&p.available?p.percent:null;
      return h(Card,{title:child?label('执行会话预算','Executor budget'):label('本会话上下文预算','Session context budget')},p?h('div',{'data-nx-budget':true},h('dl',{className:'nxMetaGrid'},...[[label('提供方 / 模型','Provider / model'),[p.provider,p.model].filter(Boolean).join(' / ')||'unknown'],[label('窗口','Window'),num(p.contextWindow)+' · '+source],[label('压缩阈值','Compaction threshold'),num(p.compactThreshold)],[label('阈值来源','Threshold source'),p.thresholdSource||'unknown'],[label('当前用量','Current usage'),pct===null?label('尚无可信水位（首步或未测量）','No usage sample yet (first step or unmeasured)'):`${num(p.pressure)} / ${num(p.contextWindow)} · ${pct}%`]].flatMap(([k,v])=>[h('dt',{key:'l'+k},k),h('dd',{key:'v'+k},v)])),...(p.warnings||[]).slice(0,3).map((w,i)=>h('p',{key:i,className:'nxHint'},String(w)))):h('p',{className:'nxNote'},label('预算服务不可用，不能核实窗口或阈值。','Budget service unavailable. Window and threshold unverified.')));
    }
    function useTasks(wsId,hub,enabled){
      return usePoll(signal=>remote({workspace:wsId,hub},null,signal),enabled&&!!wsId&&!!hub,6000,[wsId,hub],`${wsId}|${hub}`);
    }
    function useDetail(wsId,hub,task,enabled){
      return usePoll(signal=>remote({workspace:wsId,hub,task},null,signal),enabled&&!!wsId&&!!hub&&!!task,7000,[wsId,hub,task],`${wsId}|${hub}|${task}`);
    }
  /* ===== NEXUS_ZONES_V1 ===== */
  async function apiGet(path){const r=await fetch(path,{credentials:'same-origin',cache:'no-store'});let b=null;try{b=await r.json();}catch{}if(!r.ok)throw new Error((b&&b.error)||('http-'+r.status));return b;}
  class Boundary extends React.Component{
    constructor(p){super(p);this.state={err:null};}
    static getDerivedStateFromError(err){return {err};}
    componentDidCatch(){}
    render(){return this.state.err?h(Card,{title:this.props.name},h('p',{className:'nxNote'},'这一块渲染出错：'+String(this.state.err&&this.state.err.message||this.state.err))):this.props.children;}
  }
  const Zone=(p)=>h(Boundary,{name:p.name},p.children);
  function useApi(path,deps){
    const [st,set]=useState({data:null,error:'',loading:true});
    const load=useMemo(()=>async()=>{if(!path)return;set(s=>({...s,loading:true}));try{const d=await apiGet(path);set({data:d,error:'',loading:false});}catch(e){set({data:null,error:String(e&&e.message||e),loading:false});}},[path]);
    useEffect(()=>{void load();},[load,...(deps||[])]);
    return {...st,reload:load};
  }
  function TreeZone({cwd,sid,hubSession}){
    const qs=[];
    if(cwd)qs.push('cwd='+encodeURIComponent(cwd));
    if(sid)qs.push('session='+encodeURIComponent(sid));
    const q=qs.length?('&'+qs.join('&')):'';
    const {data,error,loading,reload}=useApi(qs.length?('/api/nexus/collab?panel=tree'+q):'',[cwd,sid,hubSession]);
    if(!cwd&&!sid)return h(Empty,{title:'还没有会话上下文',body:'打开一个对话后再看会话树。'});
    if(loading&&!data)return h(Skeleton,{rows:3});
    if(error)return h('div',null,h('p',{className:'nxNote'},'读取会话树失败：'+error),h(Btn,{xs:true,onClick:reload},'重试'));
    if(data&&data.ok===false)return h('div',null,h('p',{className:'nxNote'},'会话树不可用：'+(data.error||'unknown')),h(Btn,{xs:true,onClick:reload},'重试'));
    const kids=(data&&Array.isArray(data.children))?data.children:[];
    const head=h('p',{className:'nxNote'},'账本目录：'+(data&&data.cwd?data.cwd:'—')+'（来源 '+(data&&data.cwdFrom?data.cwdFrom:'?')+'）');
    const rows=kids.map(function(k,i){return h('div',{key:k.id||i,className:'nxRow',style:{padding:'6px 0',borderTop:'1px solid var(--nx-line)'}},
      h('span',{className:'nxFaint'},'└'),
      h('span',{style:{fontWeight:600,fontSize:12,flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}},k.title||k.id),
      h(StatusPill,{status:k.status}),
      h('span',{className:'nxFaint',title:k.child},String(k.child||'').slice(0,12)));});
    if(!rows.length)return h('div',null,head,h(Empty,{title:'还没有子会话',body:'这个工作区还没有子会话。到 ③ 派活 先派一单，或确认该工作区已有中枢。'}));
    return h('div',null,head,h('div',{className:'nxList'},rows));
  }
  function DispatchZone({workspace,hub,sid,t,busy,onAccepted}){
    const [title,setTitle]=useState(''),[text,setText]=useState(''),[target,setTarget]=useState('');
    const [context,setContext]=useState(''),[expected,setExpected]=useState('');const autoLabel=label('自动：优先复用空闲执行对话','Auto: reuse an eligible idle worker');
    const [route,setRoute]=useState(''),[effort,setEffort]=useState(''),[error,setError]=useState(''),[pending,setPending]=useState(false),[preview,setPreview]=useState(null);
    if(!workspace||!hub||sid!==hub)return h(Empty,{title:t('cannotDispatch'),body:t('openHubFirst')});
    const ready=workspace.hubState==='ready'&&!busy&&!pending;
    const submit=async e=>{
      e.preventDefault();if(!ready||!text.trim())return;
      const [provider,model]=route.split('/');setPreview({op:'dispatch',workspace:workspace.id,hub,title:title.trim(),task:text.trim(),...(target==='@fresh'?{fresh:true}:target?{targetSessionId:target}:{}),...(context.trim()?{context:context.trim()}:{}),...(expected.trim()?{expected:expected.trim()}:{}),...(route?{provider,model,reasoningEffort:effort.trim()||undefined}:{})});setError('');
    };
    const send=async()=>{if(!ready||!preview)return;const proposal=preview;setPreview(null);setPending(true);setError('');try{
        const r=await command(sid,{...proposal,confirm:true});
        if(!r?.id)throw new Error('native-delegate-rejected');onAccepted(r.id);
      }catch(e){setError(e.message||'nexus-unavailable');}finally{setPending(false);}
    };
    const field=(name,control)=>h('label',{className:'nxField'},h('span',null,t(name)),control);
    return h('form',{className:'nxCard',onSubmit:submit,onChange:()=>setPreview(null)},
      h('h3',null,t('dispatchTitle')),field('taskTitle',h('input',{value:title,maxLength:100,placeholder:t('taskTitlePh'),onChange:e=>setTitle(e.target.value)})),
      field('goal',h('textarea',{value:text,required:true,rows:4,maxLength:5000,placeholder:t('taskTextPh'),onChange:e=>setText(e.target.value)})),
      field('targetLabel',h('select',{value:target,onChange:e=>setTarget(e.target.value)},h('option',{value:''},autoLabel),h('option',{value:'@fresh'},t('newSession')),...(workspace.targets||[]).map(v=>h('option',{key:v,value:v},v)))),
      h('details',null,h('summary',null,label('交接给执行者（可选）','Worker handoff (optional)')),h('label',{className:'nxField'},h('span',null,label('约束、已确认事实、证据与未决项（不要包含凭据）','Constraints, facts, evidence and open questions (no credentials)')),h('textarea',{value:context,rows:2,maxLength:2000,onChange:e=>setContext(e.target.value)})),field('expectedLabel',h('input',{value:expected,maxLength:2000,onChange:e=>setExpected(e.target.value)}))),
      field('routeLabel',h('select',{value:route,onChange:e=>{setRoute(e.target.value);setEffort('');}},h('option',{value:''},t('inheritRoute')),...Object.entries(ROUTES).map(([v,n])=>h('option',{key:v,value:v},v.startsWith('deepseek-official/')?(zhUi()?'公司 DeepSeek Flash · API Key':'DeepSeek Flash · company API key'):n)))),
      h('p',{className:'nxNote'},t('routeHint')),route?field('effortLabel',h('input',{value:effort,maxLength:32,placeholder:t('effortHint'),onChange:e=>setEffort(e.target.value)})):null,
      h('div',{className:'nxRow'},h('span',{className:'nxFaint'},text.length+' / 5000'),h('span',{className:'nxGrow'}),h(Btn,{kind:'primary',type:'submit',disabled:!ready||!text.trim()},pending?t('sending'):t('send'))),
      preview?h('div',{className:'nxConfirm',role:'alertdialog'},h('strong',null,label('确认发送任务？','Send this task?')),h('p',null,`${preview.targetSessionId||(preview.fresh?t('newSession'):autoLabel)} · ${preview.model||t('inheritRoute')} · ${preview.task.slice(0,120)}`),h('p',null,label('会发送任务并可能产生模型费用或文件变更；已发送的消息这一步退不回去。','This sends a task and can incur charges or change files. Sent messages cannot be undone.')),h('div',{className:'nxRow'},h(Btn,{onClick:send,disabled:pending},t('confirm')),h(Btn,{onClick:()=>setPreview(null)},t('back')))):null,
      workspace.hubState!=='ready'?h('p',{className:'nxNote'},hubLabel(workspace.hubState)):null,error?h(Banner,{code:error}):null,h('p',{className:'nxNote'},t('planHint')));
  }
  function SwitchesZone({sid}){
    const {data,error,loading,reload}=useApi('/api/nexus/collab?panel=config&session='+encodeURIComponent(sid),[sid]);
    if(!data?.config)return h('p',{className:'nxNote'},error||t('loading'));
    return h(Card,{title:label('全局允许位（只读）','Global permissions (read only)')},...['memory','delegate','safety','panel'].map(k=>h('div',{className:'nxRow',key:k},h('strong',{className:'nxGrow'},k),h('span',null,data.config[k]?.enabled?'ON':'OFF'))),h('p',{className:'nxNote'},label('会话开关与这些全局值不同。面板不改 profile 或宿主配置；总闸由配置管理员维护。','These are not session switches. The panel cannot change profile or host configuration.')));
  }
  function HealthZone({sid}){
    const {data,error,loading,reload}=useApi('/api/nexus/collab?panel=status&session='+encodeURIComponent(sid),[sid]);
    if(loading&&!data)return h(Skeleton,{rows:3});
    if(error)return h('div',null,h('p',{className:'nxNote'},'读取状态失败：'+error),h(Btn,{xs:true,onClick:reload},'重试'));
    const mods=(data&&data.modules)||{};
    const ck=(data&&data.checks)||null;
    const ckText=!ck?{tone:'muted',label:'自检未接'}:((ck.failed&&ck.failed.length)?{tone:'danger',label:'自检 '+(ck.passed||0)+'/'+(ck.total||0)+' 失败 '+ck.failed.length}:{tone:'success',label:'自检 '+(ck.passed||0)+'/'+(ck.total||0)});
    const bad=Object.values(mods).filter(m=>m&&m.error).length;
    const tone=bad?'danger':(data&&data.configError?'warn':'success');
    const label=bad?'红：有模块启动失败':(data&&data.configError?'黄：配置有降级':'绿：全部正常');
    return h('div',null,
      h('div',{className:'nxRow'},h(Pill,{tone},label),h('span',{className:'nxGrow'}),h(Pill,{tone:ckText.tone},ckText.label),h('span',{className:'nxFaint'},'v'+((data&&data.version)||'?'))),
      (ck&&ck.failed&&ck.failed.length)?h('ul',{className:'nxList'},...ck.failed.map(function(x,i){return h('li',{key:'ck'+i,style:{padding:'3px 0'}},h('span',{style:{color:'#c0392b'}},'\u2717 '),(x.title||x.id||'\u68c0\u67e5\u9879'));})):null,
      h('ul',{className:'nxList'},...Object.entries(mods).map(([k,m])=>h('li',{key:k,style:{padding:'4px 0',borderTop:'1px solid var(--nx-line)'}},
        h('span',{style:{fontSize:12,fontWeight:600}},k),
        h('span',{className:'nxFaint'},m&&m.enabled?' · 开':' · 关'),
        m&&m.error?h('span',{style:{color:'#c0392b'}},' · '+m.error):null,
        m&&m.routes?h('span',{className:'nxFaint'},' · 路由 '+(m.routes.registered?'已接':'未接')):null))),
      data&&data.configError?h('p',{className:'nxNote'},'配置：'+data.configError):null,
      ...(((data&&data.warnings)||[]).slice(0,5).map((w,i)=>h('p',{key:'w'+i,className:'nxNote'},'· '+w))),
      h('div',{className:'nxRow',style:{marginTop:6}},h(Btn,{xs:true,onClick:reload},'刷新状态')));
  }
    function Panel({sid,info}){
      useWords();
      const nav=useSyncExternalStore(bus.subscribe,bus.get,bus.get);
      const ownNav=nav.session===sid;const navView=ownNav?nav.view:'overview';const navTask=ownNav?nav.task:'';
      const visible=Boolean(info&&info.tab&&info.tab.visible);
      const [ov,refreshOv]=useOverview(sid,visible,true);
      const overview=ov.key===sid?ov.data:null;
      const shownVersion=overview?.version||VERSION||'—';
      // 客户端产物身份：服务端算 client.js 的 sha256 前 8 位（nexus_status.clientRev）。
      // 宿主 __ModuleLoader__ 只按 id 复用已加载工厂，没有版本字段；页面显示的 client 摘要与
      // nexus_status 不一致 = 浏览器还握着旧 bundle，改完 client.js 必须重启 DSH。
      const shownRev=overview?.clientRev?' · client '+overview.clientRev:'';
      const ovError=ov.key===sid?ov.error:'';
      const workspaces=overview&&Array.isArray(overview.workspaces)?overview.workspaces:[];
      const [savedWs,setSavedWs]=useState(()=>readPref(WS_KEY,''));
      const ws=workspaces.find(w=>w.id===savedWs)||workspaces.find(w=>w.id===(overview&&overview.workspace))||workspaces[0]||null;
      const wsId=ws?ws.id:'';
      const mode=overview?.sessionMode,active=mode?.enabled===true&&!mode?.pending&&!mode?.warning;
      const hub=active&&ws&&ws.hub?ws.hub:null;
      const tasksKey=`${wsId}|${hub}`;
      const [taskState,refreshTasks]=useTasks(wsId,hub,visible&&sid===hub);
      const tasks=taskState.key===tasksKey?taskState.data:null;
      const taskError=taskState.key===tasksKey?taskState.error:'';
      const taskAt=taskState.key===tasksKey?taskState.at:0;
      const rows=tasks&&Array.isArray(tasks.tasks)?tasks.tasks:[];
      const detailKey=`${wsId}|${hub}|${navTask}`;
      const [detailState,refreshDetail]=useDetail(wsId,hub,navTask,visible&&sid===hub&&navView==='tasks'&&!!navTask);
      const detail=detailState.key===detailKey?detailState.data:null;
      const detailError=detailState.key===detailKey?detailState.error:'';
      const [filter,setFilter]=useState('all');
      const [busy,setBusy]=useState('');
      const [actionError,setActionError]=useState('');
      const [confirmReplace,setConfirmReplace]=useState(false);
      const [toast,showToast]=useToast();
      const [timelinePref,setTimelinePref]=useState(()=>readPref(PREF_KEY,'open')!=='closed');
      const [openMsgs,setOpenMsgs]=useState(timelinePref);
      const [confirmAction,setConfirmAction]=useState(null);
      useEffect(()=>{setFilter('all');setConfirmReplace(false);},[wsId]);
      useEffect(()=>{setConfirmAction(null);setActionError('');},[wsId,hub,navTask,navView]);
      useEffect(()=>{if(navTask)setOpenMsgs(timelinePref);},[navTask,timelinePref]);
      const counts=useMemo(()=>{const c={all:rows.length,active:0,done:0,failed:0};for(const r of rows){if(r.status==='queued'||r.status==='running')c.active++;else if(r.status==='done')c.done++;else c.failed++;}return c;},[rows]);
      const visibleRows=useMemo(()=>rows.filter(r=>filter==='all'||(filter==='active'?(r.status==='queued'||r.status==='running'):filter==='done'?r.status==='done':['failed','timeout','interrupted','cancelled','uncertain'].includes(r.status))),[rows,filter]);
      const role=overview?overview.role:'normal';
      const canBindHere=Boolean(overview&&overview.canBind&&overview.workspace===wsId&&hub!==sid);
      const activeTask=rows.filter(r=>r.status==='queued'||r.status==='running');
      const error=actionError||ovError||(navView==='tasks'&&taskError)||(navTask&&detailError)||'';
      const lastAt=navView==='tasks'?(taskAt||ov.at):(ov.at||taskAt);
      const selectWorkspace=id=>{setSavedWs(id);writePref(WS_KEY,id);bus.set('overview','',sid);setActionError('');};
      const run=async(label,fn,ok)=>{setBusy(label);setActionError('');try{const r=await fn();if(ok)ok(r);}catch(e){setActionError(e&&e.message?e.message:'nexus-unavailable');}finally{setBusy('');}};
      const doBind=()=>{if(!ws||!canBindHere)return;setConfirmReplace(false);void run('binding',()=>command(sid,{op:'bind',confirm:true,workspace:ws.id,expected:hub||null,session:sid}),()=>{setSavedWs(ws.id);writePref(WS_KEY,ws.id);refreshOv();refreshTasks();showToast(t(hub?'taskReplaced':'hubBound'));});};
      const selectTask=id=>{bus.set('tasks',id,sid);refreshDetail();};
      const backToTasks=()=>{bus.set('tasks','',sid);refreshTasks();};
      const jumpTasks=nextFilter=>{setFilter(nextFilter);bus.set('tasks','',sid);refreshTasks();};
      const accepted=id=>{bus.set('tasks',id,sid);refreshTasks();refreshOv();refreshDetail();showToast(`${t('dispatchOk')} ${shortId(id)}`);};
      const control=(op,r)=>{if(!ws||!hub||sid!==hub||busy||r.id!==navTask)return;setConfirmAction(null);void run(op,()=>command(sid,{op,confirm:true,workspace:ws.id,hub,id:r.id,...(op==='retry'?{confirmSideEffects:true}:{})}),v=>{if(op==='retry')accepted(v.id);else{refreshTasks();refreshDetail();showToast(`${t(op==='cancel'&&(v.cancellationRequested||v.task?.status==='cancelled')?'cancelAck':'checkedAck')} ${statusLabel(v.task?.status)}`);}});};
      const refreshAll=()=>{refreshOv();refreshTasks();if(navTask)refreshDetail();setActionError('');};
      const showSettings=navView==='settings';
      const showTasks=navView==='tasks';
      const hubState=ws&&ws.hubState?ws.hubState:(hub?'bound':'none');
      const header=h('header',{className:'nxHead'},
        h('div',{className:'nxBrand'},h('span',{className:'nxMark','aria-hidden':'true'},'N'),h('div',{className:'nxGrow'},h('h2',{className:'nxTitle'},t('title')),h('p',{className:'nxSub'},t('subtitle')))),
        h('div',{className:'nxTools'},
          h('span',{className:'nxFaint',title:lastAt?new Date(lastAt).toLocaleString():''},ovError?t('stale'):lastAt?`${t('updated')} ${fmtClock(lastAt)}`:t('never')),
          h('button',{type:'button',className:'nxIconBtn',onClick:refreshAll,disabled:Boolean(busy)||ov.pending||taskState.pending,title:t('refresh'),'aria-label':t('refresh')},ov.pending||taskState.pending?h(Spinner):h(Icon,{name:'refresh'}))));
      const ZONE_NAMES=[['overview','项目'],['tree','会话树'],['dispatch','派活'],['tasks','回执'],['settings','开关'],['health','状态']];
      const tabs=h('nav',{className:'nxTabs',role:'tablist','aria-label':t('title')},
        ...ZONE_NAMES.map(([id,label])=>h('button',{key:id,type:'button',role:'tab',className:'nxTab','aria-selected':navView===id,
          onClick:()=>{bus.set(id,'',sid);setActionError('');if(id==='tasks')refreshTasks();}},
          label, id==='tasks'&&rows.length?h('span',{className:'nxTabCount'},rows.length):null)));
      const todayLine=()=>{try{
        const d=new Date();
        const key=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
        const todays=rows.filter(r=>typeof r.finishedAt==='string'&&r.finishedAt.slice(0,10)===key);
        const done=todays.filter(r=>r.status==='done').length;
        const failed=todays.filter(r=>r.status==='failed').length;
        const spans=todays.map(r=>{const a=Date.parse(r.createdAt),b=Date.parse(r.finishedAt);return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?(b-a)/1000:null}).filter(n=>n!=null&&n>0);
        const avg=spans.length?Math.round(spans.reduce((x,y)=>x+y,0)/spans.length):0;
        return key+' · '+t('completed')+' '+done+' · '+t('failedFilter')+' '+failed+(avg?' · '+avg+'s':'');
        }catch{return '';}
      };
      const overviewView=()=>{
        if(!overview&&ovError)return h(Banner,{code:ovError,onRetry:refreshOv});
        if(!overview&&ov.loading)return h(Skeleton,{rows:4});
        if(!overview)return h(Empty,{title:t('trouble'),action:h(Btn,{onClick:refreshOv},t('retry'))});
        const roleText=role==='hub'?t('roleHub'):role==='child'?t('roleChild'):t('roleNormal');
        const roleDesc=role==='hub'?t('roleHubDesc'):role==='child'?t('roleChildDesc'):t('roleNormalDesc');
        return h(React.Fragment,null,
          h(Card,{title:t('workspace'),extra:workspaces.length?h('span',{className:'nxFaint'},`${workspaces.length} ${t('workspace')}`):null},
            workspaces.length?h('label',{className:'nxField'},h('span',null,t('selectWorkspace')),h('select',{value:wsId,onChange:e=>selectWorkspace(e.target.value),'aria-label':t('selectWorkspace')},...workspaces.map(w=>h('option',{key:w.id,value:w.id},w.title||shortId(w.id))))):h('div',{className:'nxMuted'},t('noWorkspaces')),
            ws?h('div',{className:'nxRow'},h(Dot,{tone:hub?hubTone(hubState):'muted'}),h('div',{className:'nxGrow'},h('strong',null,hub?t('hubAssigned'):t('noHub')),h('p',{className:'nxFaint'},hub?`${shortId(hub)}${hub===sid?' · '+t('currentHub'):''}`:t('workspaceHint'))),h(HubPill,{state:hubState})):null,
            ws?h('div',{className:'nxRow'},
              hub?h(Btn,{kind:hub===sid?'ghost':'primary',onClick:()=>hub===sid?openPanel('tasks','',sid):openSession(hub),disabled:busy},hub===sid?t('openTasks'):t('openHub'),h(Icon,{name:'chevron',size:13})):null,
              !hub&&canBindHere?h(Btn,{kind:'primary',onClick:()=>setConfirmReplace(true),disabled:Boolean(busy)},busy==='binding'?t('binding'):t('bindHere')):null,
              hub&&canBindHere?h(Btn,{onClick:()=>setConfirmReplace(true),disabled:Boolean(busy)},busy==='replacing'?t('replacing'):t('replaceHere')):null,
              hub?h(Btn,{kind:'quiet',onClick:()=>openPanel('tasks','',sid)},t('goTasks')):null
            ):null,
            confirmReplace?h('div',{className:'nxConfirm',role:'alertdialog','aria-label':t('replaceTitle')},h('strong',null,t('replaceTitle')),h('p',{className:'nxHint'},`${wsId} → ${sid} · `+label('修改此工作区绑定；历史保留。可在原对话重新绑定。','Changes this workspace binding; history remains. Rebind from the original conversation to reverse.')),h('div',{className:'nxRow'},h(Btn,{kind:'primary',xs:true,onClick:()=>doBind(false),disabled:Boolean(busy)},busy==='binding'?t('binding'):t('confirm')),h(Btn,{xs:true,onClick:()=>setConfirmReplace(false)},t('cancel')))):null,
            !overview.canBind&&!hub?h('p',{className:'nxNote'},t('noBind')):null),
          h(Card,{title:t('role'),extra:h(Pill,{tone:role==='hub'?'success':role==='child'?'info':'neutral'},roleText)},
            h('p',{className:'nxMuted'},roleDesc),
            role==='child'&&overview.parent?h('div',{className:'nxRow'},h(Btn,{xs:true,onClick:()=>openSession(overview.parent)},t('openHub')),h('span',{className:'nxFaint'},shortId(overview.parent))):null,
            role==='normal'&&hub&&hub!==sid?h('p',{className:'nxNote'},t('roleHubDesc')):null),
          h(Card,{title:t('insights'),extra:h('span',{className:'nxFaint'},`${t('total')} ${counts.all}`)},
            h('div',{className:'nxStats'},
              h('button',{type:'button',className:'nxStat','data-tone':'info',onClick:()=>jumpTasks('active'),'aria-label':t('active')},h('b',null,counts.active),h('span',null,t('active'))),
              h('button',{type:'button',className:'nxStat','data-tone':'success',onClick:()=>jumpTasks('done'),'aria-label':t('completed')},h('b',null,counts.done),h('span',null,t('completed'))),
              h('button',{type:'button',className:'nxStat','data-tone':'danger',onClick:()=>jumpTasks('failed'),'aria-label':t('failedFilter')},h('b',null,counts.failed),h('span',null,t('failedFilter'))),
              h('button',{type:'button',className:'nxStat',onClick:()=>jumpTasks('all'),'aria-label':t('all')},h('b',null,counts.all),h('span',null,t('all')))),
            h('p',{className:'nxFaint nxGap'},todayLine()),
            rows.length?h('div',{className:'nxList'},...rows.slice(0,3).map(r=>h(TaskRow,{key:r.id,row:r,onClick:()=>selectTask(r.id),selected:false}))):null,
            activeTask.length?h('div',{className:'nxList'},...activeTask.slice(0,3).map(r=>h(TaskRow,{key:r.id,row:r,onClick:()=>selectTask(r.id),selected:navTask===r.id}))):h('p',{className:'nxNote'},hub?t('noTasksActive'):t('noHub')),
            hub?h('div',{className:'nxRow'},h(Btn,{kind:'quiet',xs:true,onClick:()=>openPanel('tasks','',sid)},t('goTasks'),h(Icon,{name:'chevron',size:12})),contextAvailable()?h(Btn,{kind:'quiet',xs:true,onClick:openContext},t('openContext')):null):null,
            h('p',{className:'nxNote'},t('overviewNote'))));
      };
      const taskDetail=()=>{
        if(!navTask)return null;
        if(detailState.loading&&!detail)return h(Skeleton,{rows:5});
        if(detail&&detail.error)return h(React.Fragment,null,h(Btn,{kind:'quiet',xs:true,onClick:backToTasks},h(Icon,{name:'back',size:12}),t('back')),h(Banner,{code:detail.error,onRetry:refreshDetail}));
        if(!detail)return h(React.Fragment,null,h(Btn,{kind:'quiet',xs:true,onClick:backToTasks},h(Icon,{name:'back',size:12}),t('back')),detailError?h(Banner,{code:detailError,onRetry:refreshDetail}):h(Skeleton,{rows:4}));
        const task=detail.task||{};const messages=Array.isArray(detail.messages)?detail.messages:[];const occ=detail.occupancy;
        return h(React.Fragment,null,
          h('div',{className:'nxRow'},h(Btn,{kind:'quiet',xs:true,onClick:backToTasks},h(Icon,{name:'back',size:12}),t('back')),h('span',{className:'nxGrow'}),h(CopyBtn,{text:task.id||''})),
          h(Card,{title:t('taskList'),extra:h(StatusPill,{status:task.status})},
            h('h4',{style:{fontSize:13,fontWeight:650,overflowWrap:'anywhere'}},task.title||task.id), h(ReviewInfo,{task}),
            h('dl',{className:'nxMetaGrid'},h('dt',null,t('task')),h('dd',null,shortId(task.id)),h('dt',null,t('created')),h('dd',null,fmtAgo(task.createdAt)||'—'),task.finishedAt?h('dt',null,t('finished')):null,task.finishedAt?h('dd',null,fmtAgo(task.finishedAt)):null,task.classification?h('dt',null,t('kind')):null,task.classification?h('dd',null,t(task.classification==='native'?'classificationNative':'classificationWorkspace')):null),
            task.spinning?h('div',{className:'nxBanner','data-tone':'warn',role:'status'},h('strong',null,'\u6253\u8f6c\uff1a'),String(task.spinning)):null,
            h('dl',{className:'nxMetaGrid'},h('dt',null,t('goal')),h('dd',{className:'nxGoal'},task.text||t('unknownValue')),h('dt',null,t('targetLabel')),h('dd',null,(task.target||task.child||(task.delivery==='new'?t('newSession'):t('unknownValue')))+(task.selectionReason?' · '+task.selectionReason:'')),h('dt',null,t('routeLabel')),h('dd',null,describeRoute(task.requestedRoute)||t('unknownValue')),h('dt',null,t('actualRoute')),h('dd',null,describeRoute(task.actualRoute)||t('unknownValue')),task.expected?h('dt',null,t('expectedLabel')):null,task.expected?h('dd',null,task.expected):null),
            task.failure||task.failedStage?h('div',{className:'nxBanner','data-tone':'warn',role:'alert'},h('strong',null,t('failedReason')),h('span',null,task.failure||t(task.failedStage==='startup'?'failedStartup':'failedExecution'))):null,
            !task.retryable&&['failed','cancelled','interrupted','timeout','uncertain'].includes(task.status)?h('p',{className:'nxHint'},t('legacyHint')):null,
            sid===hub?h('div',{className:'nxRow'},...['retry','cancel','reconcile'].filter(op=>op==='retry'?task.retryable:op==='cancel'?task.cancellable:task.reconcilable).map(op=>h(Btn,{key:op,xs:true,onClick:()=>setConfirmAction({op,id:task.id}),disabled:Boolean(busy)||hubState!=='ready'},t(op==='retry'?'retryTitle':op==='cancel'?'cancelTask':'reconcile')))):null,
            sid===hub&&confirmAction?.id===task.id&&((confirmAction.op==='retry'&&task.retryable)||(confirmAction.op==='cancel'&&task.cancellable)||(confirmAction.op==='reconcile'&&task.reconcilable))?h('div',{className:'nxConfirm',role:'alertdialog','aria-label':t(confirmAction.op==='retry'?'retryTitle':confirmAction.op==='reconcile'?'reconcile':'cancelTask')},h('p',null,t(confirmAction.op==='retry'?'retryWarning':'cancelWarning')+' '+label('已发消息和已发生的执行副作用，这一步退不回去。','Messages and side effects already produced cannot be undone.')),h('p',{className:'nxNote'},`${task.target||t(task.delivery==='new'?'newSession':'unknownValue')} · ${describeRoute(task.requestedRoute)||t('unknownValue')}`),h('div',{className:'nxRow'},h(Btn,{xs:true,kind:'primary',onClick:()=>control(confirmAction.op,task),disabled:Boolean(busy)||hubState!=='ready'},t('confirm')),h(Btn,{xs:true,onClick:()=>setConfirmAction(null)},t('back')))):null,
            task.child&&task.classification?h('div',{className:'nxRow'},h(Btn,{xs:true,kind:'primary',onClick:()=>{if(!openChild(task,hub))setActionError('outside-workspace');}},t('childOpen'))):null,
             task.child?h(BudgetView,{data:occ,child:true}):null),
          h(Card,{title:t('receipt'),extra:detail.truncated?h(Pill,{tone:'muted'},t('receiptTruncated')):null},
            detail.receipt?h('pre',{className:'nxPre'},detail.receipt):h('p',{className:'nxNote'},['queued','running'].includes(task.status)?t('waitingReceipt'):t('noReceipt'))),
          h(Card,{title:`${t('messages')}${messages.length?` · ${messages.length}`:''}`,extra:null},
            messages.length?h(React.Fragment,null,
              h('details',{className:'nxDetails',open:openMsgs,onToggle:e=>setOpenMsgs(e.currentTarget.open)},
                h('summary',null,t('messagesCount').replace('{n}',String(messages.length))),
                h('ol',{className:'nxMsgs'},...messages.map(m=>h('li',{key:m.key,className:'nxMsg','data-kind':m.kind},h('div',{className:'nxMsgHead'},h('span',{className:'nxMsgKind'},t(m.kind==='assignment'?'msgAssignment':m.kind==='toHub'?'msgToHub':m.kind==='toChild'?'msgToChild':'msgSettled')),m.at?h('span',null,fmtClock(m.at)):null),h('pre',{className:'nxPre'},m.text)))))):h('p',{className:'nxNote'},t(detail.timelineAvailable?'noMessages':'noTimeline')),
            h('p',{className:'nxNote'},t('sourceNote'))));
      };
      const tasksView=()=>{
        if(!overview&&ovError)return h(Banner,{code:ovError,onRetry:refreshOv});
        if(!overview)return h(Skeleton,{rows:4});
        if(!ws)return h(Empty,{title:t('noWorkspaces')});
        if(hub&&sid!==hub)return h(Empty,{title:t('receipt'),body:label('回执只在所属中枢展示。','Open the owning hub to view its receipts.'),action:h(Btn,{onClick:()=>openSession(hub)},t('openHub'))});
        if(navTask)return taskDetail();
        const notHub=Boolean(hub&&hub!==sid);
        const busyHub=hubState==='busy';const outHub=hubState==='outOfDirectory';const badHub=hubState==='unavailable';const boundHub=hubState==='bound';
        const canDispatch=Boolean(hub&&sid===hub&&hubState==='ready');
        return h(React.Fragment,null,
          !hub?h(Empty,{title:t('noHub'),body:t('roleHubDesc'),action:h(Btn,{kind:'primary',onClick:()=>openPanel('overview','',sid)},t('createHub'))}):null,
          hub&&notHub?h('div',{className:'nxBanner','data-tone':'warn',role:'status'},h('strong',null,t('cannotDispatch')),h('div',{className:'nxRow'},h(Btn,{xs:true,kind:'primary',onClick:()=>openSession(hub)},t('openHub')))):null,
          hub&&sid===hub?h(Card,{title:t('dispatchTitle'),extra:h(Pill,{tone:busyHub||boundHub?'warn':outHub||badHub?'danger':'success'},busyHub?t('hubBusy'):outHub?t('hubOut'):badHub?t('hubUnavailable'):boundHub?t('hubBound'):t('hubReady'))},
            h('p',{className:'nxNote'},t('dispatchHint')),
              h('p',{className:'nxEmptyDispatch nxFaint'},t('dispatchInChatHint')),
            tasks&&tasks.available===false?h('p',{className:'nxNote'},t('delegateMissing')):null):null,
          h(Card,{title:t('taskList'),extra:h('div',{className:'nxRow'},h('span',{className:'nxFaint'},`${t('total')} ${rows.length}`),h(Btn,{kind:'quiet',xs:true,onClick:refreshTasks,disabled:taskState.pending,ariaLabel:t('refreshTasks')},taskState.pending?h(Spinner):h(Icon,{name:'refresh',size:12})))},
            hub?h('div',{className:'nxFilters'},...[['all','all',counts.all],['active','active',counts.active],['done','completed',counts.done],['failed','failedFilter',counts.failed]].map(([id,label,count])=>h('button',{key:id,type:'button',className:'nxFilter','aria-pressed':filter===id,onClick:()=>setFilter(id)},`${t(label)}${count?` ${count}`:''}`))):null,
            taskState.loading&&!tasks?h(Skeleton,{rows:3}):null,
            tasks&&!tasks.available?h(Empty,{title:t('noDelegate')}):null,
            tasks&&tasks.available?(visibleRows.length?h('div',{className:'nxList'},...visibleRows.map(r=>h(TaskRow,{key:r.id,row:r,onClick:()=>selectTask(r.id),selected:false}))):h(Empty,{title:filter==='active'?t('noTasksActive'):filter==='done'?t('noTasksDone'):filter==='failed'?t('noTasksFailed'):t('noTasks')})):null));
      };
      const settingsView=()=>h(React.Fragment,null,
        h(Card,{title:t('settingsPref')},
          h('label',{className:'nxRow',style:{gap:8,cursor:'pointer'}},h('input',{type:'checkbox',checked:timelinePref,onChange:e=>{const v=e.target.checked;setTimelinePref(v);setOpenMsgs(v);writePref(PREF_KEY,v?'open':'closed');}}),h('span',null,t('showMessages'))),
          h('p',{className:'nxNote'},t('showMessagesDesc'))),
        h(Card,{title:t('plugins')},
          h('ul',{className:'nxList'},...[
            ['safety','safetyNote'],['context','contextNote'],['progress','progressNote'],['tokens','tokensNote']
          ].map(([key,note])=>h('li',{key,style:{borderTop:'1px solid var(--nx-line)',padding:'7px 0'}},h('strong',{style:{fontSize:12}},t(key)),h('p',{className:'nxNote'},t(note))))),
          contextAvailable()?h(Btn,{xs:true,onClick:openContext},t('openContext')):null),
        h(Card,{title:t('about')},
          h('dl',{className:'nxMetaGrid'},h('dt',null,t('aboutVersion')),h('dd',null,shownVersion+shownRev),h('dt',null,t('aboutApi')),h('dd',null,'/api/nexus/collab'),h('dt',null,t('notes')),h('dd',null,t('sourceNote'))),
          h('p',{className:'nxNote'},t('aboutStorage')),
          h('div',{className:'nxRow'},h(Btn,{xs:true,onClick:refreshAll,disabled:Boolean(busy)},t('refreshAll')))));
      return h('article',{className:'nx nxPanel','data-role':overview?role:'normal'},h('style',null,css),
        header,h(ModeControl,{key:sid,sid,mode}),active?tabs:null,
         (navView==='overview'||navView==='health'||!active)?h(BudgetView,{data:overview?.pressure}):null,
        error?h(Banner,{code:error,retryLabel:'refresh',onRetry:()=>{setActionError('');refreshAll();}}):null,
        toast?h(Toast,{toast}):null,
        active?h(Zone,{name:'面板'},
          navView==='overview'?h(Zone,{name:'① 项目'},overviewView())
          :navView==='tree'?h(Zone,{name:'② 会话树'},h(TreeZone,{cwd:(ws&&ws.path)||'',sid,hubSession:hub}))
          :navView==='dispatch'?h(Zone,{name:'③ 派活'},h(DispatchZone,{key:wsId+'|'+hub,workspace:ws,hub,sid,t,busy:Boolean(busy),onAccepted:accepted}))
          :navView==='settings'?h(Zone,{name:'⑤ 开关'},h(SwitchesZone,{sid}))
          :navView==='health'?h(Zone,{name:'⑥ 状态'},h(HealthZone,{sid}))
          :h(Zone,{name:'④ 回执'},tasksView())):null);
    }
    function Dock({sid}){
      useWords();
      const [ov,refresh]=useOverview(sid,true);
      const overview=ov.key===sid?ov.data:null;
      const workspaces=overview&&Array.isArray(overview.workspaces)?overview.workspaces:[];
      const ws=workspaces.find(w=>w.id===overview.workspace)||workspaces[0]||null;
      const hub=ws&&ws.hub?ws.hub:null;
      const role=overview?overview.role:'normal';
      return h('div',{className:'nx nxDock','data-role':role},h('style',null,css),h(ModeControl,{key:sid,sid,mode:overview?.sessionMode,compact:true}),ov.error?h(Banner,{code:ov.error,onRetry:refresh}):null,
        h('div',{className:'nxRow'},h('span',{className:'nxNote nxGrow'},overview?.sessionMode?.enabled?(role==='child'?t('roleChild'):role==='hub'?t('roleHub'):t('roleNormal')):label('命令：/nexus on · off · status','Commands: /nexus on · off · status')),h(Btn,{xs:true,onClick:()=>openPanel('overview','',sid)},t('openPanel'))));
    }
    function CrossFooter({sid}){
      useWords();
      const [ov]=useOverview(sid,true);
      const overview=ov.key===sid?ov.data:null;
      const ws=overview&&Array.isArray(overview.workspaces)?overview.workspaces.find(w=>w.id===overview.workspace):null;
      const own=Boolean(overview&&overview.role==='hub'&&ws&&ws.hub===sid);
      const [taskState]=useTasks(ws?ws.id:'',ws?ws.hub:null,own);
      const rows=own&&taskState.key===`${ws?ws.id:''}|${ws?ws.hub:''}`&&taskState.data&&Array.isArray(taskState.data.tasks)?taskState.data.tasks:[];
      if(!own||!rows.length)return null;
      const active=rows.filter(r=>r.status==='queued'||r.status==='running');
      const show=active.length?active:rows;
      return h('div',{className:'nx nxFooter'},h('style',null,css),
        h('div',{className:'nxRow'},h(Dot,{tone:active.length?'info':'muted'}),h('strong',null,`${t('footerTasks')} · ${rows.length}`),h('span',{className:'nxGrow'}),h(Btn,{kind:'quiet',xs:true,onClick:()=>openPanel('tasks','',sid)},t('openAll'))),
        h('div',{className:'nxList'},...show.slice(0,3).map(r=>h(TaskRow,{key:r.id,row:r,onClick:()=>{openPanel('tasks',r.id,sid);},selected:false}))));
    }
    function HeaderLink({sid}){
      useWords();
      const [ov]=useOverview(sid,true);
      const overview=ov.key===sid?ov.data:null;
      if(!overview)return null;
      const ws=Array.isArray(overview.workspaces)?overview.workspaces.find(w=>w.id===overview.workspace):null;
      if(overview.role==='hub')return h('span',{className:'nx nxHeaderLink'},h('style',null,css),h(Btn,{kind:'quiet',xs:true,onClick:()=>openPanel('tasks','',sid),title:t('footerTasks')},h(Icon,{name:'open',size:12}),t('footerTasks')));
      if(overview.role==='child'&&overview.parent)return h('span',{className:'nx nxHeaderLink'},h('style',null,css),h(Btn,{kind:'quiet',xs:true,onClick:()=>openSession(overview.parent),title:t('openHub')},h(Icon,{name:'chevron',size:12}),t('openHub')));
      if(ws&&ws.hub&&ws.hub!==sid)return h('span',{className:'nx nxHeaderLink'},h('style',null,css),h(Btn,{kind:'quiet',xs:true,onClick:()=>openSession(ws.hub),title:t('openHub')},h(Icon,{name:'chevron',size:12}),t('hubShort')));
      return null;
    }
    const dispose=ctx.sidebarRightTabs.register({id:KEY,kind:KIND,priority:'extension',title:()=>t('title'),guide:[{id:'collaboration',order:18,title:()=>t('title'),description:()=>t('hubDesc')}]});
    ctx.effect(()=>dispose);
    for(const [slot,blank] of [['conversation.hero.options',true],['conversation.composer.dock',false]])ctx.slots.inject(slot,()=>ctx.slots.register({name:slot,id:'dsh-nexus/mode',order:5},props=>{
      const isBlank=props.useSession(s=>s.blank);
      return props.sessionId&&Boolean(isBlank)===blank?h(Dock,{key:props.sessionId,sid:props.sessionId}):null;
    }));
    ctx.slots.inject(FOOTER,()=>ctx.slots.register({name:FOOTER,id:'dsh-nexus/workspace-tasks',order:25},props=>props.sessionId?h(CrossFooter,{key:props.sessionId,sid:props.sessionId}):null));
    const header='conversation.session.header.actions';
    ctx.slots.inject(header,()=>ctx.slots.register({name:header,id:'dsh-nexus/workspace-entry',order:45},props=>props.sessionId?h(HeaderLink,{key:props.sessionId,sid:props.sessionId}):null));
    ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register({name:'sidebar.right.pane.tab',key:KEY,id:KEY},props=>{const info=props.useTabInfo();return h(Panel,{key:props.sessionId||'none',sid:props.sessionId,info});}));
    ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register({name:'sidebar.right.pane.tab',key:KIND,id:KIND},props=>{const info=props.useTabInfo();return h(Panel,{key:props.sessionId||'none',sid:props.sessionId,info});})); /* PANE_DUAL */
  }
  return {name:'dsh-nexus',inject:['slots','locale','layout','sidebarRight','sidebarRightTabs','uiWorkspace'],apply};
}});

# 实现导航

[用户可见行为和限制](campus-capabilities.md)不在这里重复。本页用于从任务定位代码和测试。测试列中的文件都位于 `test/`，命令见[开发说明](development.md#本地开发与验证)。

[插件清单](../package.json)和 [Cordis patch](../cordis.patch.yml) 装配 Host、原生工具、MCP 桥以及桌面 bundle。桌面通过 [客户端 API](../src/client/api.mjs) 请求 [Host](../src/host.mjs) 的 `/api/ustc-campus`；对话工具的路径见[下文](#对话工具与确认)。

## 桌面与日程

| 改什么 | 从哪里读 | 定向测试 |
| --- | --- | --- |
| 宿主槽位、侧栏、工作台导航、主题、共用组件 | [client.mjs](../src/client.mjs) 注册主区、侧栏和工具卡；[CampusApp.jsx](../src/client/CampusApp.jsx) 组装页面；[api.mjs](../src/client/api.mjs) 管主题偏好，[material.mjs](../src/material.mjs) 管样式，[ui.jsx](../src/client/ui.jsx) 管共用组件；[PluginInfoDrawer.jsx](../src/client/PluginInfoDrawer.jsx) 管信息与更新，[FeedProfileDialog.jsx](../src/client/FeedProfileDialog.jsx) 管兴趣与脱敏身份；[fault-diagnosis.mjs](../src/client/fault-diagnosis.mjs) 从故障按钮启动独立宿主会话 | `client-v2.test.mjs`（先构建）、`theme.test.mjs` |
| 周历叠课、重叠时段、截止点 | [AgendaView.jsx](../src/client/AgendaView.jsx) 渲染，[week-layout.mjs](../src/week-layout.mjs) 计算布局；自动同步的数据由 [account-data.mjs](../src/account-data.mjs) 汇集 | `week-layout.test.mjs`、`owner-cache.test.mjs` |
| ICS 导入、本地待办／便笺、隐藏与恢复 | [AgendaView.jsx](../src/client/AgendaView.jsx) → [local-agenda.mjs](../src/local-agenda.mjs) → [calendar.mjs](../src/calendar.mjs) / [local-items.mjs](../src/local-items.mjs)。隐藏的校方事项按账号加前缀，本地自建事项不带前缀。JSON 读写在 [local-store.mjs](../src/local-store.mjs) | `calendar.test.mjs`、`state.test.mjs`、`local-items.test.mjs`；影响对话时加 `mcp.test.mjs` |
| 综合日程查询 | [planning.mjs](../src/planning.mjs) 汇总 `campus_agenda`，Host 通过 `readAgenda` 提供学校及本地日历数据；`blocksTime` 供资讯判断日程冲突 | `planning.test.mjs`、`mcp.test.mjs` |
| 未登录演示 | [demo-agenda.mjs](../src/demo-agenda.mjs) 按所看的北京时间周生成合成条目，[host.mjs](../src/host.mjs) 决定能否导入或显示。仅存导入开关，不写入本地事项或个人快照 | `demo-agenda.test.mjs`、`week-layout.test.mjs` |
| 资讯页、NotifAI 页、校务页、对话卡片、打开复查链接 | [FeedView.jsx](../src/client/FeedView.jsx)、[NotifAiView.jsx](../src/client/NotifAiView.jsx)、[NotifAiDetailDialog.jsx](../src/client/NotifAiDetailDialog.jsx)、[SafeMarkdown.jsx](../src/client/SafeMarkdown.jsx)、[ServicesView.jsx](../src/client/ServicesView.jsx)、[ToolCards.jsx](../src/client/ToolCards.jsx)、[DeepLinkDialogs.jsx](../src/client/DeepLinkDialogs.jsx)、[result-links.mjs](../src/result-links.mjs) | `client-v2.test.mjs`（先构建）；按下面的业务入口补测 |

## 账号与数据

- **浏览器安装**：只有学号登录页在缺少浏览器时提供下载操作。Host 检查缺失状态和显式确认后才调用安装；不要把它注册为 MCP 工具。恢复登录和打开验证窗口共用浏览器选择逻辑。
- **凭据与退出**：凭据服务不可用时仍允许手动登录；退出时分别报告凭据和 Cookie 的清理结果。不要把服务故障当成凭据已删除。

- **登录与续期**：[SchoolAccountDialog.jsx](../src/client/SchoolAccountDialog.jsx) → [host.mjs](../src/host.mjs) → [school.mjs](../src/school.mjs)。独立浏览器会话由 `school.mjs` 管理，原生 CAS 登录所需的稳定风控设备标识保存在数据目录的 `school-device.json`（退出登录或切换账号时删除）；系统凭据由 [school-vault.mjs](../src/school-vault.mjs) 管理，动态口令（TOTP）内嵌在同一账号的单条系统凭据记录中一对一绑定，随账号删除或换号同步清除；TOTP 编解码（`otpauth://`、`otpauth-migration://`、Base32）、风控设备指纹上报及 CAS 原生 API 登录与二次验证（默认提交 `trustDevice=true`）由 [school-totp.mjs](../src/school-totp.mjs) 提供。对应 `school.test.mjs`、`school-vault.test.mjs`、`school-totp.test.mjs`。
- **Blackboard 会话**：入口和跳转判断见 [school-blackboard.mjs](../src/school-blackboard.mjs)，会话仍由 `school.mjs` 管理。业务调用需要时才从 Blackboard 官方入口恢复登录，兼容校外访问验证跳转。复用有效会话，不在后台保活；普通 Blackboard 过期不改写教务连接状态。`bb-login` 只由桌面打开本人验证窗口；独立窗口重新核实教务账号归属后才交回会话。
- **Blackboard 课程范围**：本学期作业按教务选课名单筛课程，历史学期课程不混入；名单或学期未识别时结果标为未核对完整，不猜测本学期课程。
- **Blackboard 作业提交**：[bb.mjs](../src/bb.mjs) 通过学校会话访问 Blackboard，换号时清除手选附件的准备单。提交只有两条路径，都不冻结附件、不落盘附件副本、不留提交回执，提交后也不再做二次确认：`ctx.ustcBb.request({ courseId, contentId })` 返回 `{ id, assignment: { courseId, contentId, title, reviewUrl }, state: 'awaiting_materials', message }`，供校园页手动选附件；`submitDirect`（给完整绝对路径）与校园页表单都直接提交，返回 `{ state, message, assignment }`，`state` 为 `submitted`、`uncertain` 或 `stopped_before_write`，不得带文件路径、附件详情或回执。超时等结果不明时为 `uncertain`，只能说明结果不明，不能据此判定失败；`stopped_before_write` 表示请求未发出。旧版本留在本机的附件副本不主动删除。对应 `bb.test.mjs`。
- **账号生命周期**：[account-lifecycle.mjs](../src/account-lifecycle.mjs) 管在途读请求和确认；退出或换号时先取消旧账号操作并清草稿，再清理个人快照。卸载只停任务，不清账号数据。学校会话核实归属后通过 `onAccountVerified` 绑定本地日程和推荐偏好，业务快照无权改变归属。[feed-profile.mjs](../src/feed-profile.mjs) 协调身份与推荐。对应 `school.test.mjs`、`owner-cache.test.mjs`、`state.test.mjs`。
- **个人快照与后台同步**：[account-data.mjs](../src/account-data.mjs) 调度刷新，[account-sources.mjs](../src/account-sources.mjs) 定义各来源时效及故障规则，[snapshot-cache.mjs](../src/snapshot-cache.mjs) 管缓存。作业分类和勾销规则见 [bb-assignments.mjs](../src/bb-assignments.mjs)，二课资讯转换见 [youth-feed.mjs](../src/youth-feed.mjs)，推荐快照见 [account-snapshot.mjs](../src/account-snapshot.mjs)。旧请求晚到时不能把数据写回来。对应 `owner-cache.test.mjs`。
- **校园身份画像**：[campus-identity.mjs](../src/campus-identity.mjs) 只保留白名单学籍字段，结合校务快照推导常用园区和五育缺口。退出学校账号清理个人校务快照，但保留已提取的粗粒度画像；另一学校账号不会继承。工作台的「清除画像」须二次确认，清空后暂停自动识别。
- **本地日程和公开缓存**：[local-agenda.mjs](../src/local-agenda.mjs) 管导入日历与用户事项，[state.mjs](../src/state.mjs) 管收藏和资讯偏好；班车使用 [campus-transit.mjs](../src/campus-transit.mjs) 的独立公开缓存。不要把本地用户事项或公开班车缓存划入退出学校账号时清理的个人快照。对应 `state.test.mjs`、`local-items.test.mjs`、`owner-cache.test.mjs` 和 `campus-transit.test.mjs`。

### 桌面 API 约定

| 操作 | 改动时要保留的契约 |
| --- | --- |
| `agenda` | 已有个人快照时先切片返回，按需后台刷新；显式 `refresh: true` 或无快照需要回源时可以等待上游。`stale`、`syncing` 用于界面同步状态，`cachedAt` 是该账号**课表**快照时间，不代表考试、二课、作业和预约全部刷新。`freshness` 按课表、考试、二课、BB 作业、图书馆预约分别给出 `at` 与 `stale`，桌面据此显示「同步时间」；图书馆按西区、高新分别显示，多个查询周取最早读取时间。`faults` 按来源保留并发故障，`fault` 只表示首项。诊断只转交 `faults.mjs` 白名单里的来源和错误码。`refresh: true` 会等待作业与预约来源回源。 |
| `demo-agenda` | 仅在无已验证账号所有权、明确未登录时接受 `enabled`。`agenda` 以真实账号状态决定 `demoAvailable` 和 `demoActive`；登录、续期或有本人快照时均不得混入示例。示例只读，`agenda-local` 不返回示例，MCP 仅在未登录且显式 `includeDemo` 时返回。 |
| `feed` / `refresh` | 桌面的 `feed` 只查询缓存；网络刷新走 `refresh`。`page` / `pageSize` 在筛选、去重和排序之后切片，返回 `total`、`totalPages` 等分页字段。`refresh` 的 `force: true` 跳过失败后的冷却间隔立即重查；全部内置源失败且没有任何可显示条目时，`feed` 结果带 `fault`。MCP 的 `campus_public_search` 另用 `offset` / `limit`，公开源冷启动时可以刷新。 |
| 资讯日期语义 | `publicItem` 对判为活动、但来源既不是活动类（`kind: 'event'`）也不是二课报名池、且没有具体时间的条目返回 `date: null` 和 `publishDate`（原 `date`），桌面显示「活动时间：未注明」与「发布于」。二课报名中条目和有具体时间的条目不变。`feedItem` 透传 `publishDate`。 |
| `notifai-list` / `notifai-sync` / `notifai-detail` | 列表和搜索只读本地缓存；显式同步及首次打开未缓存的正文才访问公开接口。截止日期是北京时间日历日。旧资讯仍走 `feed`。同步降级时只有本机一条缓存都没有（`cachedCount === 0`）才报故障；同步完成后桌面按当前筛选重读缓存列表，不用同步响应里带回的列表。 |
| `notifai-bookmark` / `notifai-to-todo` / `notifai-feedback` | 阅读收藏和本地待办独立；只有确认待办表单才写日程。有用、不感兴趣、阅读、收藏与主动搜索复用本地兴趣画像。 |
| `feed-profile` / `feed-profile-identity` | 共用画像提供教务自动读取的脱敏校园身份（常驻校区由课表推导，不开放手动覆盖）和中文来源名；桌面可调整关注阶段与自动识别开关。MCP 按需返回生效的粗粒度标签。 |
| `plugin-info` / `plugin-set-beta` / `plugin-check-update` / `plugin-apply-update` | 信息读取不联网。`plugin-set-beta` 接受 `{ enabled: boolean }`，返回含 `betaEnabled` 的插件信息。默认只看正式版；开启后也接受 GitHub Pre-release 中的 `x.y.z-beta.N`。切换后重查，不自动安装或降级。宿主管理版仅提供信息。下载失败不触碰旧版。不支持安全替换时提供已校验的本地安装包。 |
| `campus-shuttle` | 桌面按日期自动选表，可手动覆盖；`autoScheduleType` 是自动判断，`dayType` 是本次实际用表，手动切换在 `dayBasis` 标记为 `manual_override`，标签读 `dayBadge`。MCP 不指定表型时可返回两套，不应擅自认定某套为当天运行。桌面 `force: true` 立即回源重查，失败时沿用缓存并带 `stale`；`source.fetchedAt` 是时刻表读取时间，MCP 结果一并返回 `dayBasis`、`dayBadge` 与 `fetchedAt`。桌面切换选择后先清空旧结果，新结果须与当前选择一致才显示。 |
| `school-exams` | 桌面 `force: true` 跳过 2 小时缓存立即回源；`checkedAt` 是本次查询时间，刷新失败仍显示旧安排时桌面标「沿用缓存」。 |
| `bb-requests` | 桌面只读出手动选附件所需的准备列表 `[{ id, assignment, busy }]`，不带准备单、回执或附件副本。multipart 表单字段（`id`、`files`、`comment`、`resubmit`、`allowLate`）不变，上传即直接提交，返回与 `submitDirect` 相同的 `{ state, message, assignment }`；`uncertain` 不能据此判定失败，`stopped_before_write` 表示未发出。 |

## 对话工具与确认

- [skills.mjs](../src/skills.mjs) 经 [tools.mjs](../src/tools.mjs) 在 `skills` 服务可用时注册四个内嵌技能，卸载由宿主回收。制度目录只作路由，正文从校方读取；服务导航只提供入口。帮助和排障按安装版本的 Git 标签读取[功能指南](campus-capabilities.md)与[排障问答](troubleshooting.md)，本地保留只读与确认边界。验收时用日常 DSH 的新会话核对技能选择、原文链接和工具轨迹。
- MCP 注册使用 `toolLoading: 'on-demand'`。支持的宿主将描述第一行列入目录，参数细节放到后续行；不另写旧版加载器，也不把原生工具放入 MCP。

1. [mcp.mjs](../src/mcp.mjs) 注册 stdio 工具；[mcp-host.mjs](../src/mcp-host.mjs) 通过本地 IPC 将明确列出的操作交给 Host。MCP 子进程的公开数据目录与 Host 分开，不访问学校浏览器或 系统凭据。不要把登录凭据、Cookie 或原始上游响应送进工具结果。
2. 对话中的西区／高新预约、高新取消预约和二课报名／取消先准备草稿，再由 [tools.mjs](../src/tools.mjs) 通过 [approval.mjs](../src/approval.mjs) 发起主对话确认。校园页二课入口复用同一套资格校验与结果核对，但在自己的确认界面提交，不接收对话草稿。**Blackboard 有两条路径，都直接提交、不再在对话里确认**：用户给出本机文件完整绝对路径时走 `bb_submit_assignment`（相对路径直接拒绝）；手动选附件时走 `bb_request_submission` 取得链接，在校园页选好文件后直接点击提交。两条路径都不冻结附件、不留附件副本、不产生回执，也没有事后二次确认；结果只给 `submitted` / `uncertain` / `stopped_before_write` 与 `message`、`assignment`。
3. 写入结果应区分已核实、待核实和未提交；保留官方复查入口或可定位的本地深链。待核实时查状态，不自动重发写请求。校方写入、核实和本地同步是不同步骤。Blackboard 提交没有回执：`uncertain` 只能说明结果不明，不能据此判定失败，核对以 Blackboard 官方记录为准。
4. 规划查询由 [planning.mjs](../src/planning.mjs) 的 `queries` 驱动：MCP 仅在 `CAMPUS_MCP_PLANNER=1`（Host 具备 `campus_agenda` 处理器）时注册，Host 端在 `mcp-host.mjs` 按工具名逐个挂处理器，带日期区间的先过 `boundedRange`（含首尾最多 31 天），IPC 超时放宽到批量档。结果须带 `state`、`complete` 和各来源的读取情况，`sources` 末尾固定列出本地日历 `{ name: '本地日历', complete, fetchedAt: null }`，本地有截断或告警时 `complete` 为 `false`；只读，不报名、不提交。
5. 改工具名、参数、结果或注册条件时，沿 `mcp.mjs` → `mcp-host.mjs` → `host.mjs` 查调用链；有原生确认的再查 `tools.mjs`，有对话卡的再查 `client.mjs` 和 `ToolCards.jsx`。用 `mcp.test.mjs` 验证 stdio 行为，再按业务补测；改卡片时加 `client-v2.test.mjs` 和实际桌面验收。
6. [faults.mjs](../src/faults.mjs) 在业务、Host、MCP、原生工具与桌面之间传递结构化故障。桌面只把允许的入口名和故障类别带入新会话，不附原始错误、工具参数或日志。AI 可以在本机只读排查。对外发布统一走 `tools.mjs` 的 `campus_report_issue`：[issue-report.mjs](../src/issue-report.mjs) 再脱敏并生成完整预览，主对话本人确认后才调用 GitHub CLI。对应 `client-v2.test.mjs`、`issue-report.test.mjs`、`mcp.test.mjs`。

### 对话工具索引

以 [MCP `registerTools`](../src/mcp.mjs) 和 [原生工具 `apply`](../src/tools.mjs) 的参数与结果为准。宿主按服务能力启用部分工具，原生确认依赖 `userQuestions`。

| 模块 | MCP 工具 | DSH 原生工具 |
| --- | --- | --- |
| 教务 | `school_timetable_status`、`school_timetable`、`school_grade_terms`、`school_grades`、`school_exams` | — |
| 本地日程 | `calendar_list`、`calendar_edit` | `campus_save_event` |
| 资讯、资料、评课 | `campus_public_search`、`course_reviews`、`campus_feed_feedback`、`campus_tune_feed_topic`、`campus_custom_feeds` | — |
| 班车 | `campus_shuttle` | — |
| 第二课堂 | `youth_list_activities`、`youth_activity_detail`、`youth_credits_attendance`、`youth_request_enroll`、`youth_request_cancel`、`youth_action_status` | `campus_submit_youth_action` |
| 西区图书馆 | `library_space_categories`、`library_space_availability`、`library_my_reservations`、`library_request_booking`、`library_booking_status` | `campus_submit_library_booking` |
| 高新图书馆 | `hs_library_categories`、`hs_library_availability`、`hs_library_my_reservations`、`hs_library_request_booking`、`hs_library_request_cancel`、`hs_library_booking_status` | `campus_submit_hs_library` |
| Blackboard | `bb_list_courses`、`bb_list_assignments`、`bb_inspect_assignment`、`bb_submit_assignment`、`bb_request_submission` | — |
| 综合日程 | `campus_agenda` | — |
| 反馈 | — | `campus_report_issue` |

## 业务入口

| 业务 | 实现入口 | 定向测试 |
| --- | --- | --- |
| 教务课表、考试、成绩、培养方案 | [school.mjs](../src/school.mjs) 管会话，[school-read.mjs](../src/school-read.mjs) 读课表和学籍，[school-url.mjs](../src/school-url.mjs) 管教务和登录地址。另见 [exams.mjs](../src/exams.mjs)、[grades.mjs](../src/grades.mjs)、[training-plan.mjs](../src/training-plan.mjs)。培养方案由 [TrainingPlanDialog.jsx](../src/client/TrainingPlanDialog.jsx) 调 Host | `school.test.mjs`、`exams.test.mjs`、`grades.test.mjs`、`training-plan.test.mjs`；同步变化加 `owner-cache.test.mjs` |
| Blackboard | [bb.mjs](../src/bb.mjs) 读课程、作业和提交状态，并直接提交；[bb-actions.mjs](../src/bb-actions.mjs) 管手动选附件的准备单与路径直交，两条路径都不冻结附件、不留副本、无回执、无事后二次确认；[bb-todos.mjs](../src/bb-todos.mjs) 管本地勾销状态。本学期课程按教务选课名单筛，历史学期课程不混入，名单或学期未识别时不承诺结果完整。 | `bb.test.mjs`、`owner-cache.test.mjs`；周历截止点加 `week-layout.test.mjs` |
| 青春科大 | [YouthActivities.jsx](../src/client/YouthActivities.jsx) 管列表与学时，[YouthDetailDialog.jsx](../src/client/YouthDetailDialog.jsx) 管场次和确认；[youth.mjs](../src/youth.mjs) 读取校方数据，[youth-actions.mjs](../src/youth-actions.mjs) 管报名或取消；[account-data.mjs](../src/account-data.mjs) 同步资讯和周历 | `youth.test.mjs`、`mcp.test.mjs`；同步加 `owner-cache.test.mjs`、`automatic-activities.test.mjs` |
| 西区／高新图书馆 | 西区 [library-spaces.mjs](../src/library-spaces.mjs) 查空间，[library-booking.mjs](../src/library-booking.mjs) 管预约，[library-approvals.mjs](../src/library-approvals.mjs) 管西区确认草稿；高新 [hs-library.mjs](../src/hs-library.mjs) 管查询、预约与取消 | `library-spaces.test.mjs`、`library-booking.test.mjs`、`hs-library.test.mjs`；预约同步加 `owner-cache.test.mjs` |
| 资讯、推荐、订阅 | [feed.mjs](../src/feed.mjs) 抓取公开源，[recommender.mjs](../src/recommender.mjs) 与 [ranking-v2.mjs](../src/ranking-v2.mjs)、[ranking-profile.mjs](../src/ranking-profile.mjs) 排序并维护画像，[custom-feeds.mjs](../src/custom-feeds.mjs) 管自定义源，[state.mjs](../src/state.mjs) 合并查询和保存反馈 | `public.test.mjs`、`extra-feeds.test.mjs`、`recommender.test.mjs`、`campus-identity.test.mjs`、`custom-feeds.test.mjs`、`state.test.mjs` |
| NotifAI 公开通知 | [notifai.mjs](../src/notifai.mjs) 存本机 SQLite、搜索与转换待办；[notifai-upstream.mjs](../src/notifai-upstream.mjs) 只读取公开接口；`campus_public_search(scope: 'notifai')` 走既有 IPC，不复用旧资讯源 | `notifai.test.mjs`、`mcp.test.mjs`、`owner-cache.test.mjs` |
| 插件版本与更新 | [updater.mjs](../src/updater.mjs) 查询 GitHub Release、下载并核验包，再交宿主安装。只在宿主支持热替换（HMR）时：先把 `replacing` 写入磁盘，再调用 `beforeReplace`（Host 传入 `school.prepareReplacement`）确认学校浏览器已释放并取得恢复函数，然后才移除旧版。准备被拒绝或 6 秒内没有答复时保留旧版并转为手动安装；旧版未被卸载的收尾（移除被拒、安装失败后恢复旧版、等重启生效）会调用恢复函数让旧版继续可用，已卸载的旧版不恢复；迟到的答复只用来恢复旧版，不再继续替换 | `updater.test.mjs`、`owner-cache.test.mjs` |
| 也西书架与评课 | [materials.mjs](../src/materials.mjs) 查公开资料索引，[icourse.mjs](../src/icourse.mjs) 查公开评课 | `public.test.mjs`、`icourse.test.mjs` |
| 校园班车 | [campus-transit.mjs](../src/campus-transit.mjs) 解析时刻表、节假日与换乘；`force` 让 `load` 立即回源，失败时返回缓存并标 `stale` | `campus-transit.test.mjs`；工具输出变化加 `mcp.test.mjs` |

校方接口的公开研究入口：教务考试可对照 [pyustc 的 EAMS 实现](https://github.com/USTC-XeF2/pyustc/tree/62c02d8) 和 [Life-USTC 客户端](https://github.com/Life-USTC/client-core/tree/00b699f)；成绩和西区研讨室可对照 [ustc-school-mcp](https://github.com/CPZIOO4/ustc-school-mcp/tree/6c4268d)。青春科大 `queryById` 是取详情的数据接口，不是可在浏览器打开的官方活动页；官网直链需在登录态从不同场次验证，不用门户首页替代。

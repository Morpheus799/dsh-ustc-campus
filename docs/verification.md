# 历史验证记录

本页保留 `v0.1.0` 至 `v0.2.14` 当时的验收结果和截图，不作为新版的功能说明或发布清单。当前功能的实测分类见 [功能与实测状态](campus-capabilities.md#功能与实测状态)，新改动按 [本地开发与验证](development.md#本地开发与验证) 执行。

# v0.2.14 本地构建与验证（Windows）

- **西区图书馆并发与统一认证跳转**：`library-spaces.mjs` 的 `openSession` 增加已登录快速跳过（跳过无谓标签页）、并发请求合并去重（同一轮多接口共享单页检测），以及等待统一认证自动跳转回官方页后再判定登录态，消除高并发时提前掐断引发的超时与误报未登录。
- **Blackboard 截止时间排序**：课程卡片抓 `dueText` 时把含具体日期且带「截止/最后提交时限」的行排在「完成时间」等说明之前，确保真实截止 `12/07 05:00` 排在首位。
- **青春科大志愿签到全站保护**：查志愿签到列表传入 `userId`，且当上游仍返回全站级总数（如超过 1000 条）时清空并跳过非本人记录。
- **构建与测试**：`npm run build`、`npm run test:campus`、`npm run smoke:upstreams` 与文案套话审计全部通过；打包生成 `delivery/dsh-ustc-campus-0.2.14.tgz`，安装至用户日常 `desktop` 配置并于 `C:\Users\user\Documents\deepseek-harness\default-workspace` 完成全功能并发只读核验与 6 号大研宣讲真实报名→取消闭环测试。

# v0.2.13 本地构建与验证（Windows）

- **统一身份认证前端异步挂载兼容**：修复 `id.ustc.edu.cn` 在 `domcontentloaded` 时表单尚未挂载完毕导致后台 CAS 自动续期立即退出的问题，改为轮询等待 Vue 登录表单挂载后再提交并核验跳回，随后安装至用户日常 `desktop` 配置完成全部可见真账号并发与报名/取消实测。

# v0.2.12 本地构建与验证（Windows）

- **半登录状态统一身份认证（CAS TGC）自动续期**：定位并修复实际桌面端配置中出现「教务系统在线，但 Blackboard / 青春科大 / 图书馆全部提示需要登录」的根因——当 `jw.ustc.edu.cn` 会话仍有效而 `id.ustc.edu.cn` 统一认证过期时，`withSchoolContext` 现在会自动合并去重检查统一认证状态并用本机已保存凭据静默续期（遇 MFA 或修改密码立即安全停下），遇 `not_connected` / `authentication_required` 时自动续期并重试一次。
- **构建与测试**：`npm run build`、`npm run test:campus`（`313` 项测试：`312` 项通过、`0` 项失败、`1` 项非 Windows 跳过）、`npm run smoke:upstreams`（全部 `9` 个公开资讯源与也西书架 `001046`）、文案套话审计（`0` 命中）全部通过；打包生成 `delivery/dsh-ustc-campus-0.2.12.tgz` 并安装至用户日常 `desktop` 配置进行可见实测。

# v0.2.11 本地构建与验证（Windows）

- **青春科大修复与字段清晰化**：
  - 修复 `deriveCancelPolicy` 误判：对齐官方页面逻辑，以 `signInfo === 1` 判定活动「不可取消报名」；未报名列表/详情页 `cancelSign: '0'` 不再拦截尚未报名的活动，仅在实际已报名记录存在 `cancelSign === '0'` 时判定不可取消。
  - 澄清五育学时汇总字段：补全总学时 `totalHours` 与明确说明 `sumScore` / `averageRatingOutOf5` 为五育星级评分均值（满分 5 分）；`moduleActivities` 为空时省略；系列活动展示为 `系列活动（看子场次）`。
- **并发学校会话与超时错误处理**：`school.mjs` 的 `withSchoolContext` 改为并发安全共享读（并在 `dropLive`/`close` 时优雅等待在途读完成），解除多工具并发相互阻塞；`mcp-host.mjs` 与 `mcp.mjs` 延长请求超时并将超时/空结果统一为显式报错提示，消除并发偶发吐裸 `null` 或残缺空壳问题。
- **Blackboard 截止时间提取**：`parseAssignments` 优先提取含真实日期/时间的截止语句，合并详情页 `dueText` 并保留助教描述中的时限说明，历史记录补全 `dueAt` 解析。
- **构建与测试**：`npm run build`、`npm run test:campus`（`312` 项测试：`311` 项通过、`0` 项失败、`1` 项非 Windows 跳过）、`npm run smoke:upstreams`（全部 `9` 个公开资讯源与也西书架 `001046`）、文案套话审计（`0` 命中）全部通过；打包生成 `delivery/dsh-ustc-campus-0.2.11.tgz`，随后直接安装至用户默认 `desktop` 配置并于用户默认工作区进行真账号对话实测。

# v0.2.10 本地构建与验证（Windows）

- **登录引导统一**：Blackboard、青春科大、西区/高新图书馆、成绩与考试在未登录时统一返回结构化未登录状态与引导文案（指向左侧「校园」页右上角登录），附对应官网复查链接，不再直接抛底层会话异常或出现误导的「请核对官网记录」。
- **工具去重与简化**：移除 DSH 原生重复包装工具（`campus_agenda`、`campus_find_items`、`campus_edit_item`、`campus_feed`、`campus_materials`），统一使用 MCP 工具（`calendar_list` 新增 `includeDemo`，`campus_public_search` 新增 `scope`/`offset` 且仅传 `query` 时默认查课程资料，西区图书馆工具描述统一冠以 `西区图书馆`）。
- **校园班车修复**：`campus_shuttle` 的 `scheduleType` 支持中文 `工作日`/`节假日`；修复经东区转太湖路园区周日空班次错误提及「中区」的文案；去重中区到高新园区同一物理班次重复条目并精简输出。
- **高新图书馆与第二课堂体验优化**：高新图书馆支持直接按房号 `roomCode` 预约与取消，未传时段时不附带默认 `07:00-08:00` 占位结论，去除重复字段与内部字段，草稿过期时间改为 ISO 时间与 `validMinutes: 15`；青春科大不限人数活动改为 `capacity: null, unlimited: true` 并移除原始魔法数字状态字段。
- **文案全面清理**：清理全部运行时提示、工具描述与文档中的僵硬防御式套话，正则审计 0 命中。
- **构建与测试**：`npm run build` 通过；`npm run test:campus` 共 309 项测试，308 项通过、0 项失败（1 项非 Windows 跳过）；`npm run smoke:upstreams` 全部 9 个公开资讯源与也西书架索引正常返回；`npm pack` 生成 `delivery/dsh-ustc-campus-0.2.10.tgz`。真账号只读实测待用户确认后开展。

# v0.2.9 本地构建与验证（Windows）

- **高新园区图书馆（`hs.lib.ustc.edu.cn`）**：完成静默 CAS 登录、空间分组与分区查询、房间占用与预约规则摘要（`ruleSummary`）、本人历史记录查询，以及对话内确认式预约/取消与历史记录读回；需要平面图选座或团队审核文档的分区直接引导至官网。
- **第二课堂**：实现活动列表（报名中/已结束/已报名，含 `报名人数/人数上限` 与剩余名额 `remainingSlots`）、详情（含取消规则、现场签到提示与系列子活动）、德智体美劳学时与志愿签到记录查询，以及对话确认报名/取消与异步落库读回。
- **西区图书馆**：修复 `earliestResvTime` 与 `latestResvTime` 提前窗口判定反转问题，补充 48 小时提前窗口（`earliestResvTime=2880`）回归测试，并在空间查询结果中增加开放状态与规则摘要。
- **Blackboard 未交核对与直接交作业**：`bb_list_assignments` 支持 `checkStatus: true` 逐项核对提交状态，新增 `bb_inspect_assignment` 识别空白表单（`not_submitted`）、草稿（`draft_present`）与历史提交，全程只读不触发新尝试；新增 `bb_submit_assignment` 支持传入本机文件路径直接上传提交并核对官方回执，无需去校园页选文件或二次确认。
- **校园班车**：接入高新园区（`/xyy`）与太湖路园区（`/thl`），补充中区就近东/西区站点换乘建议，并实网解析核对官方页面（保留官网太湖路周日表头重复的原始提示）。
- **文案与工具去防御化**：精简重写全部 MCP / DSH 工具描述、运行时提示及项目文档。
- **构建与测试**：`npm run build` 通过；`npm run test:campus` 共 306 项测试，305 项通过、0 项失败（1 项非 Windows 跳过）；`npm run smoke:upstreams` 全部 9 个公开资讯源与也西书架索引正常返回；`npm pack` 生成 `delivery/dsh-ustc-campus-0.2.9.tgz`。真实 DSH 宿主端对话确认闭环待安装复测。

# v0.2.8 本地候选（Windows，未发布）

- 取消独立 Windows 确认弹窗，Blackboard 与西区研讨室改为在 DSH 对话内确认。构建、打包和 87 项针对性测试通过，覆盖拒绝、取消、只读限制、防重复发送以及合成提交与读回。
- 隔离 DSH Desktop 0.2.2-rc.5 已安装验证包，实际 Qwen4 Max 对话调用了研讨室提交工具并准确拦截无效请求；有效草稿的真宿主确认提交闭环与真实学校写入尚待实测。
- 核对了图书馆西区与高新预约入口：前者进入西区系统，后者经独立入口跳转校方登录。

# v0.2.6 本地候选（Windows，未发布）

- 课表、考试与本人二课使用同一个日历刷新入口；打开日程页自动查询，页面可见时每 5 分钟检查，手动刷新实时拉取。
- 隔离 DSH Desktop 0.2.2-rc.5：Qwen4 Max 调用 `calendar_edit` 创建合成待办并生成校园页复查链接，点击可直接跳转定位；加速时钟验证 5 分钟自动轮询与后台暂停生效。
- 82 项针对性测试通过，常用配置已安装并确认主界面各入口可见（未接入账号，词元工坊未测）。

# v0.2.5 本地候选验证（Windows，未发布）

- 校园页主动同步本周已报名二课，区分空结果、未登录、失败与部分同步；列表缺少报名标记时自动查活动详情确认。
- 学校浏览器平时最小化，遇二次验证保留原官方页面等待本人处理，完成后自动恢复同步。

# v0.2.4 本地候选验证（Windows，未发布）

- 同一配置内的 BB 提交由本机账本先锁定确认权再进入确认流程；确认超时或宿主异常退出时，确认锁最多保留 120 秒后释放。
- 已完成跨进程合成作业并发确认与锁过期恢复测试，未向学校上传。

# v0.2.3 本地候选验证（Windows，未发布）

- 完成 BB 与西区图书馆授权剥离网页层，只允许宿主发起最终确认；西区图书馆支持读取当日官方本人预约记录。

# v0.2.2 本地候选验证（Windows，未发布）

- **真实读**：真账号核对教务课表带日期课次、成绩汇总及西区图书馆空间分类/占用/本人记录；个人考试接口在测试窗口期返回空，有考场条目由合成数据验证；东/西/南区校车已用官方页面核对。
- **Qwen4 Max 桌面聊天**：在隔离 profile 实测调用 `school_timetable`、`calendar_edit`、`calendar_list` 成功。

# v0.1.1 验证记录（Windows）

- **隔离桌面实测**：未登录提示与独立浏览器拉起正常；Qwen4-Max 实测触发 `campus_public_search`（LUG 活动）与 `school_timetable_status`。
- 根据视觉评审建议优化了主入口可见度、状态反馈及空状态展示。

![桌面校园页显示等候登录；无账号信息](./images/campus-login-011.png)

# v0.1.0 验证记录（Windows）

- 离线测试 48 项、`npm run smoke:upstreams`、`npm pack --dry-run --json` 通过。
- 在 DeepSeek Harness Desktop 0.2.2-rc.5 与词元工坊桌面 0.2.205 验证了本地 ICS 导入（含重复规则 `EXDATE`/`RDATE`/`RANGE=THISANDFUTURE` 处理）、LUG 活动收藏及也西书架 `001046` 查询。

![原版宿主中的校园页面；图为合成课表与考试](./images/campus-desktop.png)

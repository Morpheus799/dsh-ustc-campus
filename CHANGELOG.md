# 更新日志

科大校园工作台（`dsh-ustc-campus`）的版本变化，面向使用者。

- 日期均为北京时间（UTC+8）。
- 内容来自 [GitHub Releases](https://github.com/TwinJades/dsh-ustc-campus/releases)、[npm 发布记录](https://www.npmjs.com/package/dsh-ustc-campus?activeTab=versions) 和仓库提交历史；每节附来源链接。
- 没有单独发布过的版本，在首次带上这些改动的版本下注明。

## v0.6.0 — 未发布

- **更新通道**：点校园页右上角 `(i)`，可在「尝鲜版」和「稳定版」之间切换。默认使用稳定版；尝鲜版会同时检查 Beta 和正式版，由你决定是否安装。切回稳定版不会降级。由宿主统一更新时不显示此选项。

## v0.5.2 — 2026-12-14

- **更新提示**：不再把历史热更新记录显示成正在刷新。本机版本高于 GitHub 最新发布版时分别标明两个版本。

- **跨平台凭据保存**：学校账号密码除 Windows 凭据管理器外，新增 macOS 钥匙串和 Linux Secret Service；凭据保存不可用时改为手动登录。
- **浏览器回退与手动安装**：学校浏览器在 Chrome／Edge 不可用时，依次回退到系统 Chromium 和 Playwright 管理的 Chromium。Playwright Chromium 不会自动下载，只在手动触发时安装到插件自己的目录。
- **可关闭插件自更新**：插件配置 `selfUpdate: false` 时，插件不再提供检查更新和安装，校园页 `(i)` 改为提示「此版本由宿主统一更新」。

**验证范围**：macOS 和 Linux 仅完成静态代码适配，尚未真机验证。下载流程的自动化测试不代表已在各平台完成真实联网安装。

## v0.5.1 — 2026-12-13

新增四个校园对话技能，可以直接问 AI，也可以用命令指定：

- `/ustc-guidelines`：先读分类目录，再查校方原文，覆盖本研教务、证明、学生事务、就医、场馆等；第二课堂制度暂不收录。
- `/ustc-sites`：按用途找网站，区分西区与高新图书馆、校园网与校外访问，以及校方与社区入口。
- `/ustc-campus-help`：查询登录、日历导入、页面排序、通知与待办等插件用法。
- `/ustc-campus-diagnosis`：按来源排查故障，区分未连接、超时和旧缓存；不会自动发布反馈。

帮助与排障按已安装版本读取仓库文档。查原文需要联网，不需要安装 Python 或 uv。没有提高插件的最低宿主版本；技能和按需加载是否可用取决于宿主支持。

来源：[Release v0.5.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.1) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.5.1/docs/campus-capabilities.md) · [排障问答目录](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.5.1/docs/troubleshooting.md#目录) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.5.0...v0.5.1)

## v0.5.0 — 2026-12-13

- **综合日程**：对话中一次查课程、考试、已报名二课、图书馆预约、本地事项和 Blackboard 截止时间。桌面「同步时间」按来源显示最近读取时间和旧缓存。
- **校务同步**：Blackboard 识别访客门户并按需恢复登录，按教务选课名单筛本学期作业。修复西区图书馆统一认证跳转和超时误判；日程按来源显示故障及报告入口（[#5](https://github.com/TwinJades/dsh-ustc-campus/issues/5)）。
- **刷新与界面**：班车和考试手动刷新会重查校方数据；校务入口改为图标加名称；修正资讯搜索、推荐和 NotifAI 的阅读体验。

**提交行为变更**：Blackboard 接受指定的本机绝对路径直接提交，或从校园页手选文件后点击提交；没有二次确认，不再保存附件副本或回执。结果不明时请先到校方记录核对。二课和图书馆仍需本人确认。

来源：[Release v0.5.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.0) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.3...v0.5.0)

## v0.4.3 — 2026-12-08

- **Blackboard 按需登录**：会话有效就直接使用，过期才从 Blackboard 官方入口尝试恢复；校外网络会先经过学校的校外访问验证。使用已保存的凭据，不后台保活。校方要求本人验证时，校园页仍提供验证入口。普通 Blackboard 会话过期不会把教务账号标成掉线，也不会重交作业（[#1](https://github.com/TwinJades/dsh-ustc-campus/issues/1)）。
- **用 AI 排查故障**：在校园页点「报告问题」会另开对话，AI 只读排查本机可访问的信息，整理现象、脱敏证据和复现步骤；发送到 GitHub 前仍须由你核对全文并确认（[#4](https://github.com/TwinJades/dsh-ustc-campus/issues/4)）。
- **热更新**：修复从 0.4.2 等旧版热更新后学校浏览器驱动无法加载、登录状态无法核对的问题；无法确认旧浏览器已释放时不继续替换（[#3](https://github.com/TwinJades/dsh-ustc-campus/issues/3)）。
- 修复打开「资讯」即白屏；校园 `(i)` 信息抽屉里的 QQ 图标可查看交流群号 `1139146562`。

**版本说明**：v0.4.3 的最终内容是提交 [`2d90dbd`](https://github.com/TwinJades/dsh-ustc-campus/commit/2d90dbde0f55ecd8bdd0712c4cbfafd7b5dcb1b1)（12-08 18:51），Release 页面发布于当天 16:55，之后更新到该提交。已安装早期 v0.4.3 的用户不会收到同版本提示，需要重新下载 Release 页面的 `dsh-ustc-campus-0.4.3.tgz` 原地覆盖，不必卸载或清除校园数据。npm 上的 0.4.3 于 12-09 21:16 发布，打包自同一提交。

来源：[Release v0.4.3](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.3) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.2...v0.4.3)

## v0.4.2 — 2026-12-08

- 修复后台自动登录期间短窗口等待、避免并发读取误报未连接，同时保留人工登录／二次验证快速失败和 Blackboard 静默重连（[#1](https://github.com/TwinJades/dsh-ustc-campus/issues/1)）。
- 浏览器故障细分为驱动、缺失、配置占用、启动、页面异常 5 类原因并支持瞬时锁重试；热替换前优先关闭学校浏览器上下文；修复 MCP 状态和 IPC 超时诊断（[#3](https://github.com/TwinJades/dsh-ustc-campus/issues/3)）。
- 统一业务模块、Host、MCP、原生工具和桌面端的故障分类与脱敏上报流程；桌面端新增「报告问题」交互和预览确认弹窗（[#4](https://github.com/TwinJades/dsh-ustc-campus/issues/4)）。

来源：[Release v0.4.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.2) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.4.1...v0.4.2)

## v0.4.1 — 2026-12-08

- **NotifAI 公开通知页与对话检索**：新增桌面端「NotifAI」标签页，本机缓存全校 137 个公开来源近 180 天的通知，按北京时间截止日历日筛选；支持分组筛选、正文阅读、收藏和「加入待办 → 日程联动」。搜索词、推荐反馈和账号信息不发往 NotifAI 上游。
- **教务身份与课表校区自动识别**：登录教务后自动读取脱敏校园身份（学历层次、入学年份／年级、学院与专业），并由本学期课表判断常驻校区（本部／高新园区）。只保留当前关注阶段、关注关键词和自动识别开关，与资讯页和 NotifAI 共用推荐排序。
- **顶栏插件信息与更新检查**：顶栏新增 `(i)` 信息与更新抽屉，显示当前版本、仓库入口，并从 GitHub Releases 检查更新；支持时自动下载校验安装，否则回退到本地 `.tgz`。
- **Blackboard 会话恢复与问题反馈**：教务登录仍有效时独立恢复 Blackboard 会话，并区分验证窗口状态；主对话新增 `campus_report_issue`，经你确认后才创建 GitHub Issue。

版本号曾先改为 0.4.0，但没有单独发布；0.4.0 及之前的改动随 0.4.1 一起发布。

来源：[Release v0.4.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.4.1) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.4.1/docs/campus-capabilities.md) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.8...v0.4.1)

## v0.3.8 — 2026-12-07

- **Blackboard 交作业**：修复部分作业上传附件时被误判为「附件数量不一致」的问题。提交页没有可识别的截止时间时不再拦截，是否受理以 Blackboard 为准。
- **提交状态更准确**：未发出请求时显示具体原因；结果待核实时先查回执，不要重复提交。
- **校园工作台**：日程时间轴显示整点；待办、已完成和便笺改为叠卡；配色同步到常用按钮，课程、考试和截止点保留各自的语义色。
- **校务和资讯**：培养方案区分已核实的学分和待核对的课程；资讯兴趣画像显示可读话题，并可根据已确认的第二课堂报名调整推荐。

此前未单独发布的改动（12-05 至 12-06）：

- 改进课程作业和校务页，补充二课名额与周历布局。
- 恢复演示日程，改进桌面会话恢复；重写 README 和交流群说明。

来源：[Release v0.3.8](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.8) · [功能指南](https://github.com/TwinJades/dsh-ustc-campus/blob/v0.3.8/docs/campus-capabilities.md) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.3...v0.3.8)

## v0.3.3 — 2026-12-05

- 登录后，周历自动加入有明确时间的 Blackboard 作业截止点，以及西区和高新园区图书馆已确认的预约。
- 修复已参与的二课没有出现在周历的问题。
- 周历中作业截止用红色标记，考试用黄色标记，浅色和深色模式均生效。
- README 新增界面截图和可复制的 AI 安装提示词。

此前未单独发布的改动（12-04 至 12-05）：

- 校园截止时间和图书馆预约同步到日程；二课活动改为从官方个人报名列表同步。
- 周历区分作业截止和考试。

来源：[Release v0.3.3](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.3) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.3.0...v0.3.3)

## v0.3.0 — 2026-12-04

- **真后台无头静默同步**：课表、作业、成绩、二课和图书馆同步改为无头浏览器静默运行；只有二次验证或主动手动登录时弹窗。
- **整学期持久化缓存**：课表、考试、已报二课和成绩单落盘缓存，日程页上下周切换更快；退出学校账号立即清理全部个人缓存。
- **资讯真分页**：后端每页 20 条并去重，前端新增分页栏和回顶。
- **校务页与班车年表**：内置 2026–2027 年法定节假日与调休年表；「成绩与绩点」收到底部小卡片，点击查看详情。
- **安装与许可**：支持用 GitHub 仓库地址直接安装；改为 AGPL-3.0 开源协议。

修复报名中二课融合显示，以及部分已报二课不显示的问题。

来源：[Release v0.3.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.3.0) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.1...v0.3.0)

## 0.2.15 — 2026-12-03（仅 npm）

没有 GitHub Release 和标签，以下据提交记录整理：

- 校园资讯源扩充到 25 个，新增多阶段本地推荐。
- 区分活动与通知两类意图，融合二课报名中的活动。
- 支持自定义 RSS／JSON 资讯源。

来源：[npm 0.2.15](https://www.npmjs.com/package/dsh-ustc-campus/v/0.2.15) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/c234c4904020624c83fa75335100ab96ef63514f...e987baf03d9fa5800783464f05e55e805379b9f4)

## 0.2.14 — 2026-12-03（仅 npm）

没有 GitHub Release 和标签，以下据提交记录整理。0.2.8 至 0.2.13 也没有单独发布，一并列出：

- **校园日历与登录**：新增校园日历和学校登录保存。
- **校务数据与本人确认的操作**：读取课表、考试安排和成绩；二课记录不确定时不进入个人日历；支持静默登录、Blackboard 附件本人复核和预约回执核对；查询官方班车和西区研讨室数据。
- **写入确认**：校园写入需要 Windows 原生确认；Blackboard 提交前先预留确认，多个实例共用同一配置时不会重复弹窗。
- **二课**：新增每周同步入口和明确的结果状态；报名存疑时对照官方活动详情。
- **Blackboard**：支持指定本机文件路径直接提交作业。
- **登录与统一认证**：统一登录提示；自动刷新过期的统一认证会话；等待登录表单挂载后再提交。
- **图书馆与二课修复**：西区图书馆统一认证跳转合并；Blackboard 截止时间排序；二课取消报名、评分和志愿守卫修复；班车和高新图书馆体验修正。

来源：[npm 0.2.14](https://www.npmjs.com/package/dsh-ustc-campus/v/0.2.14) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.1...c234c4904020624c83fa75335100ab96ef63514f)

## v0.1.1 — 2026-12-02

修正日历分类、单来源展开限时和活动冲突判断；新增独立的学校官方登录和本地 stdio MCP。已在 DeepSeek Harness Desktop 0.2.2-rc.5 验证公共 MCP 问答和未登录状态；真实学校账号登录后的个人查询当时尚未验收。

来源：[Release v0.1.1](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.1.1) · [改动范围](https://github.com/TwinJades/dsh-ustc-campus/compare/v0.1.0...v0.1.1)

## v0.1.0 — 2026-12-02

首个版本。同一个 `.tgz` 用于 DeepSeek Harness 桌面和词元工坊。此版本只读公开资讯并维护本地日程，不提交教务或报名。

来源：[Release v0.1.0](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.1.0)

## 发布渠道对照

| 版本 | GitHub Release | npm | 日期（北京时间） |
| --- | --- | --- | --- |
| [0.5.2](https://github.com/TwinJades/dsh-ustc-campus/releases/tag/v0.5.2) | 有 | 无 | 2026-12-14 |
| 0.5.1 | 有 | 有 | 2026-12-13 |
| 0.5.0 | 有 | 无 | 2026-12-13 |
| 0.4.3 | 有 | 有 | 2026-12-08（npm 12-09） |
| 0.4.2 | 有 | 无 | 2026-12-08 |
| 0.4.1 | 有 | 无 | 2026-12-08 |
| 0.3.8 | 有 | 有 | 2026-12-07 |
| 0.3.3 | 有 | 有 | 2026-12-05 |
| 0.3.0 | 有 | 有 | 2026-12-04 |
| 0.2.15 | 无 | 有 | 2026-12-03 |
| 0.2.14 | 无 | 有 | 2026-12-03 |
| 0.1.1 | 有 | 无 | 2026-12-02 |
| 0.1.0 | 有 | 无 | 2026-12-02 |

npm 上的 `0.0.0-stage`（2026-12-03）是占位包，不是可安装的版本。

---
name: douyin-creator-mcp
description: 使用本地 douyin-creator-mcp（EGO 浏览器 + Node.js 24 MCP）管理抖音创作者账号：自动扫描 EGO 已登录抖音号、引导扫码登录、上传/挂车/定时发布视频、同步作品与留存数据、核查挂车状态、修改作品可见性、同步与回复管理评论。用户说“发抖音”“上传抖音视频”“挂车发片”“扫一下 EGO 抖音号”“拉抖音数据/留存”“改抖音作品仅自己可见”“看/回抖音评论”或要求配置 douyin-creator-mcp 时使用。
---

# douyin-creator-mcp 使用技能

> 可直接将本文件复制到 `~/.agents/skills/douyin-creator-mcp/SKILL.md`（或 Claude / Codex / Cursor / Antigravity 技能目录），让 AI 在任意对话里按标准流程调用本中台。

## 一、优先调用途径

1. **优先调用已接入的 MCP 工具**（`dy_*`，共 30 个，零 token 浪费、结构化返回）。
2. 若当前客户端尚未接入 MCP，先定位 `douyin-creator-mcp` 仓库目录，使用纯 Node CLI（`node --no-warnings <repo>/bin/cli.mjs ... --json`），或按仓库内 `AGENTS.md` 第 2 节帮用户完成一次性 MCP 接入。

## 二、标准执行流

### 1. 首次接手 / 账号准备
- 先调 `dy_health` 与 `dy_list_accounts`。
- 若尚无账号，调 `dy_scan_ego_profiles({ save: true })` 自动扫描本机全部 EGO Profile 并把已登录抖音号入库。
- 若用户想新增未登录的账号，调 `dy_login_account({ profileId })` 弹出 EGO 窗口交接扫码，用户完成后再调 `dy_scan_ego_profiles`。

### 2. 上传与发布视频（核心能力）
- **先核对清单再动手**：向用户确认账号、本地视频路径、标题、话题、可见性、是否定时，以及挂车时的商品链接 / 短标题 / 预期售价。
- **首次或高风险任务先干跑**：调用 `dy_create_publish_task` 时传 `dryRun: true`，在点击发布按钮前自动硬停并回报校验结果。
- **正式发布**：
  - 调用 `dy_create_publish_task`，务必传唯一 `batchName` 做幂等去重。
  - **注意上传页可见性枚举**：`0` = 公开、`1` = 仅自己可见、`2` = 好友可见。
  - 队列需由后台 Worker 消费（确认以 `serve` 常驻模式或 `mcp --worker` 运行）。
  - 通过 `dy_list_publish_tasks` 跟踪直至状态为 `发布成功` 并取回 19 位 `postId`。
- **异常处理与队列控制**：
  - 明确未点发布前的临时网络/页面卡顿，Worker 会自动指数退避重试（默认最多 2 次，60s → 120s），且排在新任务后面不挡队列。
  - 遇到 `PUBLISHED_WITHOUT_ANCHOR`（已发但 CDP 未检测到商品锚点）或风控时，系统会自动冻结该账号队列；**禁止未经用户核查就直接解冻**。用户确认线上处理完毕后再调 `dy_resume_account_queue`。
  - 连续多次失败触发全局自动熔断（`publishPause.paused === true`）时，先汇报 `publishPause.failures` 给用户，排查完毕后调 `dy_resume_publish_queue`；若需重排确认未发出的失败任务，调 `dy_retry_failed_tasks`（保持 `includeUnknownSentinel: false` 默认值防双发）。
  - 如需临时人工暂停/恢复全部发片，使用 `dy_pause_publish_queue` / `dy_resume_publish_queue`。

### 3. 作品数据、留存与带车核查
- 同步最新数据：`dy_sync_posts({ accounts: [...], limit: 40, wait: true })`。
- 查询指标：`dy_list_posts`（支持 `onlyGoods`、`onlyPunish`、`keyword`、`sortBy`）或单条 `dy_get_post({ account, postId, live: true })`。
- 核查挂车是否生效：`dy_check_cart_goods({ hours: 24, forceSync: true })`（新发视频建议等待约 10 分钟稳定期）。

### 4. 修改已发作品可见性
- 调用 `dy_set_post_visibility({ account, postId, visible })`。
- **注意已发作品可见性枚举（与上传页不同）**：`1` = 公开、`2` = 好友可见、`3` = 仅自己可见。
- 已挂车作品默认受保护拒绝隐藏（`CART_HIDE_BLOCKED`）；仅当用户明确同意强制隐藏挂车片时才传 `allowCartHide: true`。

### 5. 评论巡检与互动
- 先同步：`dy_sync_comments({ accounts: [...] })`。
- 汇报概况与待回列表：`dy_comment_summary` + `dy_list_comments({ replyState: "unreply" })`。
- 所有写操作（`dy_reply_comment`、`dy_post_comment`、`dy_like_comment`、`dy_delete_comment`、批量任务 `dy_create_reply_comment_task` / `dy_create_post_comment_task`）必须先经用户确认文案与范围再执行。
- 批量评论进度查询：`dy_get_batch_task` & `dy_list_batch_task_records`。
- 能力边界：抖音网页端不提供置顶评论写接口（读取 `isTop` 与批量 `skipHasTop` 均支持），不伪造置顶操作。

## 三、红线规则

- 未经用户明确授权，绝不向真实抖音账号执行发布、改可见性或发/回/赞/删评论等写操作。
- 绝不尝试绕过扫码、短信或滑块验证；遇到验证立即交回用户在 EGO 窗口人工处理。
- 绝不打印、外传或提交用户本地 `credential.json` 中的 Bearer Token 及浏览器 Cookie。

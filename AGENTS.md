# AGENTS.md — AI 代理操作手册（douyin-creator-mcp）

当你作为 AI 代理（Claude Code / Codex / Cursor / Antigravity 等）在帮用户安装、配置、排查或日常使用本仓库时，**严格遵循本文件**。

---

## 1. 仓库定位与文件地图

- **定位**：纯 Node.js 24（零外部 npm 依赖）抖音创作者中心本地中台 + MCP Server，基于本机 **EGO Browser** 运行。
- **核心边界**：仅支持抖音创作者中心（`https://creator.douyin.com`），以视频上传/挂车队列为核心，附带 EGO 自动扫号、作品与留存同步、可见性管理、评论管理。
- **关键文件**：
  - `bin/cli.mjs`：唯一 CLI 与 MCP 入口（支持 `init` / `mcp` / `serve` / `accounts` / `sync` / `posts` / `publish` / `tasks` / `visibility` / `comments`）。
  - `config.example.json` & `src/config.mjs`：分层配置模板与加载器（默认值 < `~/.douyin-creator-mcp/config.json` < `DOUYIN_MCP_*` 环境变量 < CLI 参数）。
  - `src/mcp/tools.mjs`：30 个原生 `dy_*` MCP 工具定义与路由（可选 `--vcat-compat` 开启旧别名）。
  - `src/worker_lock.mjs`：OS 级 SQLite 单实例 Worker 排他锁（防止双进程重复消费队列）。
  - `src/mcp/stdio_transport.mjs` & `src/mcp/http_transport.mjs`：stdio 与 Streamable HTTP 双传输层。
  - `src/ego/{subprocess,discovery,creator_api,publisher}.mjs`：EGO 浏览器驱动层。
  - `src/services/*.mjs`：账号、同步、可见性、评论、发布 Worker 五大服务。

---

## 2. 首次部署与接入 SOP（用户说“帮我装好 / 配起来”时按序执行）

不要跳过步骤，也不要凭空编造账号 UID 或 EGO Profile 名称：

1. **检查基础依赖**
   - 运行 `node -v`（必须 `>= 24.0.0`，依赖内置 `node:sqlite`）。
   - 运行 `ego-browser --version`（确认 EGO Browser CLI 在 `PATH` 中可用）。
   - 任一缺失时直接告知用户安装方式，不要硬跑后续命令。
2. **初始化配置并自动扫号**
   - 运行非交互初始化：
     ```bash
     node --no-warnings bin/cli.mjs init --no-scan --json
     ```
   - 运行自动扫号：
     ```bash
     node --no-warnings bin/cli.mjs accounts scan --json
     ```
   - 汇报扫到的**已登录抖音账号**（昵称 / UID / 对应 EGO Profile）以及**未登录的 Profile 列表**。
3. **引导扫码登录（仅当用户需要新增未登录账号时）**
   - 征得用户确认后，调用：
     ```bash
     node --no-warnings bin/cli.mjs accounts login --profile "<ProfileId>"
     ```
   - 该命令会在 EGO 中打开 `https://creator.douyin.com/` 并交接控制权。等用户扫码登录完成后，再执行一次 `accounts scan` 自动入库。
4. **写入对应 AI 客户端的 MCP 配置**
   - **场景 A（轻量查数 / 交互式单客户端）**：推荐 stdio 模式：
     - 命令：`node --no-warnings <绝对路径>/bin/cli.mjs mcp`
     - 若用户希望在 stdio 会话内直接自动消费发片队列，在末尾追加 `--worker`。
   - **场景 B（长期后台排队发片 / 多客户端共用）**：推荐先启动 `node --no-warnings <绝对路径>/bin/cli.mjs serve`（默认监听 `127.0.0.1:3200`，自动生成 `~/.douyin-creator-mcp/credential.json`），再把 `url` 和 `Authorization: Bearer <token>` 写入客户端。
   - **切记**：修改客户端配置文件前先读原文件并保留其他 MCP 项；不要把 `credential.json` 里的 token 提交到 Git。
5. **端到端验收**
   - 跑通本地测试：`node --no-warnings --test test/*.test.mjs`（确认全绿）。
   - 通过 MCP 或 CLI 调一次 `dy_health` 和 `dy_list_accounts`，确认账号数与运行状态正常后交付给用户。

---

## 3. 日常操作标准调用顺序（给 AI 的 Playbook）

### A. 任何操作前的起手动作
- 不确定账号别名/状态时，先调 `dy_list_accounts`（或 `dy_health`）。
- 账号列表为空时，先调 `dy_scan_ego_profiles` 自动发现。

### B. 发布普通视频 / 挂车视频
1. 先确认本地视频文件（及可选封面图）真实存在，核对账号 `frozen` 是否为 `false`。
2. **首次使用或高风险挂车片，强烈建议先跑一次干跑**：调 `dy_create_publish_task` 时传 `dryRun: true`（走完上传、填标题、选品、价格校验全流程，在点击发布按钮前硬停，绝不发出）。
3. 正式发片前，**必须向用户复述并确认**：目标账号、视频路径、标题/话题、是否挂车（商品链接/短标题/预期售价）、可见性、是否定时。
4. 确认后调 `dy_create_publish_task`（推荐给每条任务传唯一 `batchName`，天然幂等防重复建单），再用 `dy_list_publish_tasks` 跟进状态，直至 `发布成功` 并拿到 19 位 `postId`。
5. 若发的是挂车片，发布约 10 分钟后可调 `dy_check_cart_goods({ forceSync: true })` 复核线上 `with_goods`。

### C. 拉取作品数据与留存指标
- 先调 `dy_sync_posts({ accounts: [...], limit: 40, wait: true })`，再调 `dy_list_posts` 或 `dy_get_post` 读取 `view`、`view2s`（2 秒跳出率）、`view5s`（5 秒完播率）、`fullView`（完播率）、`viewTime`（平均播放秒数）及 `hasGoods` / `withGoods`。

### D. 修改作品可见性
- 调 `dy_set_post_visibility({ account, postId, visible })`。
- 已挂车作品默认受保护（会返回 `CART_HIDE_BLOCKED`）；**只有在用户明确要求强制隐藏某条挂车作品时**，才传 `allowCartHide: true`。

### E. 评论巡检与回复
1. 先调 `dy_sync_comments` 拉取最新评论，再调 `dy_comment_summary` 和 `dy_list_comments({ replyState: "unreply" })` 汇总未回复评论给用户看。
2. 先起草回复文案给用户确认，确认后再调 `dy_reply_comment` / `dy_post_comment` / `dy_like_comment` / `dy_delete_comment` 或批量任务 `dy_create_reply_comment_task` / `dy_create_post_comment_task`（配合 `dy_get_batch_task` 查进度）。
3. 评论置顶说明：抖音网页端不提供置顶写接口，但读取 `isTop`（`stick_position`）与批量发评 `skipHasTop: true` 均真实有效；不要谎称能网页置顶。

---

## 4. 必须牢记的参数细节（避免 AI 踩坑）

1. **两处可见性枚举值不同（切勿混用）**：
   - **上传页可见性**（`dy_create_publish_task` 的 `visibility` / `visibilityType`，以及 `cli.mjs publish --visibility`）：`0` = 公开、`1` = 仅自己可见、`2` = 好友可见。
   - **已发作品改可见性**（`dy_set_post_visibility` 的 `visible`，以及 `cli.mjs visibility --visible`）：`1` = 公开、`2` = 好友可见、`3` = 仅自己可见。
2. **`start: false` 与 `dryRun: true` 的区别**：
   - `start: false`：仅把任务记为 `已暂停`，Worker 不会执行。
   - `dryRun: true`：Worker 会真实跑 EGO 上传与填表回读校验，并在点发布前硬停、自动将任务标为 `已取消`。
3. **发片队列停在 `待发布` 没动**：
   - 先查 `dy_health`：① 是否用了不带 `--worker` 的 stdio 模式；② `workerLockHeld` 是否为 `false`（已有另一实例占锁）；③ `publishPause.paused` 是否为 `true`（人工暂停或连续失败自动熔断，排查后调 `dy_resume_publish_queue`）；④ `dy_list_accounts` 中该账号是否 `frozen: true`；⑤ 任务是否处于自动重试冷却中（查看 `nextRetryAt`）。
4. **失败任务重排原则**：
   - 优先使用 `dy_retry_failed_tasks`，默认只重排 `sentinelPresent === false`（确认未点发布）且账号未冻结的任务；切勿对 `sentinelPresent === true` 或 `null`（状态不明）的任务开启 `includeUnknownSentinel: true`，除非用户已人工去抖音创作者中心确认未发出。
5. **stdout 洁净原则**：
   - `bin/cli.mjs mcp` 走 stdio 协议，`stdout` 只能输出 JSON-RPC 帧；调试信息一律走 `stderr` 或 `~/.douyin-creator-mcp/server.log`。

---

## 5. 安全红线（不可违背）

- **真实写操作必先确认**：发视频、改可见性、发/回/赞/删评论、解冻队列都会作用于真实抖音账号，除用户当轮明确授权外，禁止自行写入或发测试内容。
- **禁止绕过验证与风控**：遇登录失效、扫码、短信或滑块验证时立刻停下，由用户人工在 EGO 窗口处理；不尝试任何打码或绕过手段。
- **裸发阻断不可盲目解冻**：当任务因 `PUBLISHED_WITHOUT_ANCHOR` 冻结账号时，先让用户去创作者中心核查线上作品是否缺车，确认处理完后再调 `dy_resume_account_queue`。
- **绝不泄露隐私与凭据**：禁止把 `config.json`、`accounts.json`、`credential.json`、`*.sqlite`、`*.log` 提交进 Git；严禁将 HTTP 服务暴露到 `0.0.0.0`。

---

## 6. 常见故障排错表

| 现象 | 排查方式 | 处理建议 |
|---|---|---|
| `ego-browser` 找不到 | 执行 `ego-browser --version` | 安装 EGO Browser 并将 CLI 加入 `PATH`，或在 `config.json` 设置 `browser.egoBin` 绝对路径 |
| `accounts scan` 全部未登录 | 检查 EGO 中是否已导入或登录抖音 | 用 `ego-browser import list` 导入已有浏览器 Profile，或用 `accounts login --profile "<id>"` 扫码登录 |
| 发布任务一直 `待发布` | 查 `dy_health` 的 `workerStatus`、`publishPause`、`workerLockHeld` 和 `accounts` 的 `frozen` | 确认以 `serve` 或 `mcp --worker` 运行；若全局熔断暂停先查 `publishPause.failures` 再 `dy_resume_publish_queue`；若单号冻结先查 `freezeReason` 处理后再 `dy_resume_account_queue`；若任务在退避冷却期等待 `nextRetryAt` 到点自动续跑 |
| HTTP MCP 返回 `401` | 核对请求头 `Authorization: Bearer <token>` | 对比 `~/.douyin-creator-mcp/credential.json` 中的最新 token |
| 作品同步报登录失效 | 执行 `dy_verify_accounts` | 在 EGO 对应 Profile 重新登录 `creator.douyin.com` 后复测 |

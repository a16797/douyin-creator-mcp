# douyin-creator-mcp

**纯粹抖音创作者本地中台 + 标准 MCP Server（零外部 npm 依赖，纯 Node.js 24）。**

以**视频上传 / 挂车发布队列**为核心，附带 **EGO 浏览器自动扫号、作品与留存数据同步、作品可见性管理、评论管理**等完整创作者工作流；仅专注抖音创作者单平台，不包含其他平台逻辑，不包含任何商业广告投放功能。

---

## 直接交给 AI 安装与使用（最省事）

拿到本仓库后，不需要自己一条条敲命令——直接把整个目录拖进 **Claude Code / Codex / Cursor / Antigravity**，把下面这段提示词发给 AI，它会自动读完仓库说明帮你检查环境、扫 EGO 账号并配好 MCP：

```text
请先阅读本仓库的 AGENTS.md 和 README.md，帮我完成 douyin-creator-mcp 的本地部署与接入：
1. 检查我本机的 Node.js (>=24) 和 ego-browser 是否就绪；
2. 运行初始化并自动扫描我 EGO 浏览器里已经登录的抖音创作者账号；
3. 如果有未登录的 Profile，先列出来问我哪几个需要打开窗口扫码登录；
4. 帮我把 MCP 配置写入当前 AI 客户端（优先推荐适合我发片的模式：仅查数用 stdio，需要后台排队发片用 serve 或 stdio --worker），最后调一次 dy_health 和 dy_list_accounts 验收通过。
```

### 文档导航（人看 & AI 看）

| 文件 | 给谁看 | 作用 |
|---|---|---|
| [README.md](README.md) | 人类 & AI 总览 | 3 步上手、配置参考、工具清单、CLI 速查与安全边界 |
| [AGENTS.md](AGENTS.md) | AI 编程/对话代理（自动读取） | AI 安装部署 SOP、工具调用顺序、参数避坑、安全红线与排错表 |
| [SKILL.md](SKILL.md) | 可装进个人技能库的通用 Skill | 复制到 `~/.agents/skills/douyin-creator-mcp/` 后，在任意对话都能直接指挥 AI 操作抖音 |
| [PROMPTS.md](PROMPTS.md) | 给同事直接复制粘贴 | 5 套现成场景提示词（一键安装、发片/挂车、看留存、回评论、排错解冻） |
| [config.example.json](config.example.json) | 配置模板 | 全部可调参数及默认值 |

---

## 核心特性

- **零外部依赖**：基于 Node.js 24 原生 `node:sqlite` + `node:http` + ESM，无需 Python、无需 `npm install`。
- **双协议 MCP 接入**：
  - **stdio 模式**（默认，推荐给 Claude Desktop / Cursor / Codex / Antigravity 直接拉起）
  - **Streamable HTTP 模式**（`127.0.0.1` 本地常驻守护 + Bearer Token 鉴权 + 内置异步发布 Worker）
- **EGO 浏览器自动发现**：一条命令扫描 EGO 全部 Profile，自动识别已登录抖音创作者账号并入库；未登录 Profile 可一键弹窗交接扫码。
- **生产级发片防线（类 Vcat 队列 + 安全重试 + 熔断）**：
  - **可配多队列并发（默认 1 队列，可配 1–3）**：多号轮转交错发布，同账号严格串行加锁，不同账号按配置并行且错峰拉起
  - **三分类智能失败处理**：
    - **A 类（风控/登录/挂车上限/缺锚点/哨兵已写）**：0 自动重试，仅冻结该异常账号，其余账号照常跑
    - **B 类（商品下架/多档核价不符/本地缺文件）**：0 自动重试，直接跳过不冻结账号、不触发全局熔断
    - **C 类（明确未点发布的临时卡顿/网络抖动，`sentinelPresent === false`）**：自动按指数退避重试（默认最多 2 次，60s → 120s），排到新任务后面不挡路；重试耗尽才标记失败并计入全局熔断
  - **全局连续失败熔断器**：默认连续 3 条非商品错误失败自动写入 `publish_pause.json` 暂停新任务领取，支持人工排查后一键恢复与安全重排
  - **OS 级单实例 Worker 锁 + 重启孤儿保护**：通过 `douyin_hub.worker.lock` 防止多进程双发，读命令不误伤在途任务
  - **CDP 挂车锚点实锤校验**：发现挂车请求缺失锚点立即阻断并冻结账号队列
  - 支持普通视频、带货挂车视频（含多档规格核价 `tierPrices`）、上传页可见性（公开 / 仅自己可见 / 好友可见）及发布前安全干跑（`--dry-run`）
- **挂车作品防误隐藏锁**：修改作品可见性时默认拒绝隐藏已挂车作品，需显式开启 `allowCartHide` 才放行。
- **可选 Vcat 兼容层**：默认只暴露 30 个简洁原生 `dy_*` 工具，传 `--vcat-compat` 或配置 `server.vcatCompat: true` 后可额外挂载 `vcat_*` 迁移别名。

---

## 快速开始（3 步上手）

### 第 1 步：准备运行环境

- 安装 **Node.js >= 24.0.0**（使用内置 `node:sqlite`）
- 安装并登录 **EGO Browser**（确认命令行 `ego-browser --version` 可用，至少在一个 Profile 中登录 `https://creator.douyin.com/`）

验证环境：

```bash
node -v
ego-browser --version
```

### 第 2 步：运行初始化向导并自动扫号

在仓库根目录执行：

```bash
node --no-warnings bin/cli.mjs init
```

向导会自动完成：
1. 检查 Node 24+ 与 `ego-browser` 可用性；
2. 在 `~/.douyin-creator-mcp/config.json` 生成默认配置（若不存在）；
3. 提示并自动扫描 EGO 浏览器 Profile，将已登录的抖音创作者账号写入本地 SQLite 与 `accounts.json`；
4. 打印可直接复制粘贴的 MCP 客户端配置片段（stdio 与 HTTP 双版本）。

非交互式初始化（例如脚本化部署）：

```bash
# 仅生成默认配置，稍后手动扫号
node --no-warnings bin/cli.mjs init --no-scan

# 非交互式直接生成配置并执行扫号
node --no-warnings bin/cli.mjs init --scan
```

如果某个 Profile 尚未登录，可一键打开登录窗口扫码：

```bash
node --no-warnings bin/cli.mjs accounts login --profile "Profile 1"
# 扫码完成后重新扫号入库
node --no-warnings bin/cli.mjs accounts scan
```

### 第 3 步：粘贴配置接入 AI 客户端

#### 方式 A：stdio 模式（推荐，零常驻端口）

直接将下面配置贴入 **Claude Desktop / Cursor / Codex / Antigravity** 的 MCP 配置文件（将 `/path/to/douyin-creator-mcp` 替换为实际仓库目录）：

```json
{
  "mcpServers": {
    "douyin-creator": {
      "command": "node",
      "args": [
        "--no-warnings",
        "/path/to/douyin-creator-mcp/bin/cli.mjs",
        "mcp"
      ]
    }
  }
}
```

> **重要提示（发片队列 Worker）**：`bin/cli.mjs mcp` 默认只处理同步/查询/写单接口，**不自动启动后台发片 Worker**；如果要让 `dy_create_publish_task` 自动消费发片，请在 `args` 末尾加上 `"--worker"`，或使用下方方式 B 的 `serve` 常驻模式（默认开启 Worker，且支持多客户端共享同一队列）。

#### 方式 B：Streamable HTTP 模式（适合常驻发布队列与多客户端共享）

先启动本地守护服务（默认监听 `127.0.0.1:3200`，自动在 `~/.douyin-creator-mcp/credential.json` 生成随机 Bearer Token）：

```bash
node --no-warnings bin/cli.mjs serve
```

在 MCP 客户端中填入 `credential.json` 里的 `url` 与 `token`：

```json
{
  "mcpServers": {
    "douyin-creator": {
      "type": "http",
      "url": "http://127.0.0.1:3200/mcp",
      "headers": {
        "Authorization": "Bearer <替换为 credential.json 中的 token>"
      }
    }
  }
}
```

---

## `config.json` 配置参考

默认路径为 `~/.douyin-creator-mcp/config.json`（可通过 `--config <path>` 或环境变量 `DOUYIN_MCP_CONFIG` 指定）。完整模板见 [config.example.json](config.example.json)。

配置优先级：**代码内置默认值 < `config.json` < 环境变量 < CLI 参数**。

| 配置项 | 默认值 | 环境变量覆写 | 说明 |
|---|---|---|---|
| `workDir` | `"~/.douyin-creator-mcp"` | `DOUYIN_MCP_WORK_DIR` | 本地状态目录（SQLite、日志、凭据、`accounts.json`） |
| `timezone` | `"Asia/Shanghai"` | `DOUYIN_MCP_TIMEZONE` | 时间展示与自然日口径时区 |
| `browser.engine` | `"ego"` | — | 浏览器自动化引擎 |
| `browser.egoBin` | `"ego-browser"` | `DOUYIN_MCP_EGO_BIN` | EGO CLI 可执行文件名或绝对路径 |
| `browser.requestTimeoutMs` | `15000` | — | 页面内 XHR 单次请求超时（毫秒） |
| `browser.budgetMs` | `50000` | — | 单次浏览器同步会话总预算（毫秒） |
| `browser.subprocessTimeoutMs` | `120000` | — | EGO 子进程默认硬超时（毫秒） |
| `server.host` | `"127.0.0.1"` | `DOUYIN_MCP_HOST` | HTTP MCP 绑定地址（默认仅回环） |
| `server.port` | `3200` | `DOUYIN_MCP_PORT` | HTTP MCP 监听端口 |
| `server.sessionTtlMs` | `21600000` | — | HTTP MCP 会话过期时长（默认 6 小时） |
| `server.maxSessions` | `256` | — | HTTP MCP 最大并发会话数（超限按 LRU 淘汰） |
| `server.vcatCompat` | `false` | `DOUYIN_MCP_VCAT_COMPAT` | 是否额外暴露 `vcat_*` 兼容工具别名 |
| `publish.maxConcurrency` | `1` | `DOUYIN_MCP_MAX_CONCURRENCY` | 发布并发队列数（`1..3`，默认 `1` 串行；多号并发时同号仍严格串行） |
| `publish.pollMs` | `3000` | — | 发布队列轮询间隔（毫秒） |
| `publish.warmChunkSize` | `1` | — | 同号单次暖会话最多连续发布条数（默认 `1` 配合多号轮转最稳） |
| `publish.minIntervalSec` | `60` | `DOUYIN_MCP_MIN_INTERVAL_SEC` | 两次发布之间的最小冷却间隔（秒） |
| `publish.intervalJitterSec` | `15` | `DOUYIN_MCP_JITTER_SEC` | 节流间隔上的随机额外抖动上限（秒） |
| `publish.interleaveAccounts` | `true` | — | 多号轮转交错发布，降低单号高频触发风控概率 |
| `publish.maxRetries` | `2` | `DOUYIN_MCP_MAX_RETRIES` | 明确未点发布前的临时故障最大自动重试次数（`0..10`） |
| `publish.retryDelaySec` | `60` | — | 首次自动重试基础冷却秒数 |
| `publish.retryBackoffFactor` | `2` | — | 重试冷却指数退避倍率（默认 60s → 120s） |
| `publish.pauseAfterFailures` | `3` | `DOUYIN_MCP_PAUSE_AFTER_FAILURES` | 连续终端失败多少条后自动全局熔断暂停（`0` 关闭） |
| `publish.egoBaseTimeoutSec` | `180` | — | 发片子进程基础超时（秒） |
| `publish.egoPerItemTimeoutSec` | `180` | — | 暖会话内每条视频附加超时（秒） |
| `publish.progressPollMs` | `250` | — | 发布进度文件轮询间隔（毫秒） |
| `publish.cartDailyMaxDefault` | `10` | — | 新账号默认每日挂车车位上限参考值 |
| `sync.defaultLimit` | `40` | — | 单次作品同步默认拉取条数 |
| `sync.settleMinutes` | `10` | — | 新发布视频等待带车状态落稳的窗口（分钟） |
| `visibility.allowCartHideDefault` | `false` | — | 默认是否允许隐藏已挂车作品（建议保持 `false`） |
| `comments.defaultLimitPerPost` | `20` | — | 单条作品评论同步默认拉取数 |
| `comments.maxPostsPerAccount` | `20` | — | 单账号评论同步最多扫描作品数 |
| `comments.batchIntervalSec` | `30` | — | 批量发评 / 批量回复每条之间节流间隔（秒） |

---

## MCP 工具清单（原生 `dy_*`，共 30 个）

### 系统与账号（7 个）

| 工具名 | 作用 |
|---|---|
| `dy_health` | 查看服务健康状态、数据库统计、发布队列与当日挂车车位概况 |
| `dy_list_accounts` | 列出已管理抖音账号、队列冻结状态与当日车位统计 |
| `dy_scan_ego_profiles` | 扫描 EGO 浏览器 Profile，自动发现并入库已登录抖音创作者账号 |
| `dy_login_account` | 为指定 EGO Profile 打开抖音创作者中心登录页并交接人工扫码 |
| `dy_add_account` | 手动新增或更新一个抖音账号与 EGO Profile 的映射 |
| `dy_remove_account` | 从本地库移除指定账号（不删除浏览器 Profile） |
| `dy_verify_accounts` | 在线核验账号登录态并刷新粉丝数、作品数等资料 |

### 发布队列（核心，7 个）

| 工具名 | 作用 |
|---|---|
| `dy_create_publish_task` | 创建视频发布任务（支持普通片、挂车片、多档核价 `tierPrices`、定时、可见性、干跑与幂等去重） |
| `dy_list_publish_tasks` | 按账号、状态、批次或关键词分页查询发布任务队列 |
| `dy_cancel_publish_task` | 取消尚未发布成功的任务（发布中任务禁止取消以防双发） |
| `dy_resume_account_queue` | 解除因风控或锚点异常而冻结的单个账号发布队列 |
| `dy_pause_publish_queue` | 全局暂停发布队列（写入 `publish_pause.json`，不再领取新任务） |
| `dy_resume_publish_queue` | 解除发布队列全局暂停 / 自动熔断状态并重置失败计数 |
| `dy_retry_failed_tasks` | 安全重排失败任务（默认仅重排 `sentinelPresent=false` 且未冻结账号的任务） |

### 作品与可见性（5 个）

| 工具名 | 作用 |
|---|---|
| `dy_sync_posts` | 同步作品列表及留存指标（2s/5s 留存、完播率、挂车状态等） |
| `dy_list_posts` | 查询本地已同步作品（支持按账号、挂车、违规、关键词与排序筛选） |
| `dy_get_post` | 查询单条作品详情（默认读本地缓存，`live: true` 实时拉取） |
| `dy_check_cart_goods` | 核查近期发布作品线上实际带车状态（`with_goods`） |
| `dy_set_post_visibility` | 修改单条作品可见性并回读确认（`1` 公开 / `2` 好友 / `3` 仅自己可见，默认保护挂车片） |

### 评论管理（11 个）

| 工具名 | 作用 |
|---|---|
| `dy_sync_comments` | 在线拉取有评论作品的评论列表并写入本地 SQLite |
| `dy_list_comments` | 查询作品评论（支持按账号、作品、回复状态、日期、关键词筛选与 `live` 拉取） |
| `dy_comment_summary` | 查询当日评论概况（新增数、当日未回复数与累计未回复数） |
| `dy_post_comment` | 以创作者身份在指定作品下发表一级评论 |
| `dy_reply_comment` | 以创作者身份回复一条评论（`postId` 可省略，自动从缓存反查） |
| `dy_like_comment` | 以创作者身份点赞或取消点赞评论（`cancel: true` 取消） |
| `dy_delete_comment` | 以创作者身份删除指定评论 |
| `dy_create_post_comment_task` | 创建节流串行批量发表评论任务（支持 `skipHasTop` 跳过已有置顶评论的作品） |
| `dy_create_reply_comment_task` | 创建节流串行批量回复一级评论任务（默认仅回复未回复评论） |
| `dy_get_batch_task` | 按 `taskId` 查询批量任务进度与汇总结果 |
| `dy_list_batch_task_records` | 分页查询批量任务的逐条执行记录 |

> 需要兼容旧 Vcat 客户端时，启动参数加 `--vcat-compat` 或在 `config.json` 中将 `server.vcatCompat` 设为 `true`，即可额外启用对应的 `vcat_*` 别名工具。

---

## CLI 常用命令速查

所有子命令均支持 `--json`（机器可读输出）与 `--config <path>`（指定配置文件）。

```bash
# 1. 初始化与运行服务
node --no-warnings bin/cli.mjs init [--scan | --no-scan]
node --no-warnings bin/cli.mjs mcp [--worker] [--vcat-compat]
node --no-warnings bin/cli.mjs serve [--port 3200] [--host 127.0.0.1] [--no-worker] [--vcat-compat]
node --no-warnings bin/cli.mjs health
node --no-warnings bin/cli.mjs status

# 2. 账号管理与 EGO 扫号
node --no-warnings bin/cli.mjs accounts list
node --no-warnings bin/cli.mjs accounts scan [--profiles "Profile 1,Profile 2"] [--no-save]
node --no-warnings bin/cli.mjs accounts login [--profile "Profile 1"]
node --no-warnings bin/cli.mjs accounts add --uid 100000000001 --profile "Profile 1" --name "DemoAccount"
node --no-warnings bin/cli.mjs accounts remove DemoAccount
node --no-warnings bin/cli.mjs accounts verify [DemoAccount]

# 3. 作品同步与查询
node --no-warnings bin/cli.mjs sync [--accounts DemoAccount] [--limit 40]
node --no-warnings bin/cli.mjs posts [--account DemoAccount] [--limit 20] [--goods-only]

# 4. 视频发布与队列管理
node --no-warnings bin/cli.mjs publish \
  --account DemoAccount \
  --video ./demo.mp4 \
  --title "示例视频标题" \
  --desc "示例正文说明" \
  --tags "好物分享,日常开箱" \
  --visibility 0 \
  --dry-run

# 带货挂车发布（附带商品链接与短标题）
node --no-warnings bin/cli.mjs publish \
  --account DemoAccount \
  --video ./demo.mp4 \
  --title "示例好物开箱" \
  --cover ./cover.jpg \
  --product-url "https://example.com/shop/item/1000000000000000001" \
  --short-title "示例商品短标题"

node --no-warnings bin/cli.mjs tasks [--account DemoAccount] [--status 待发布]
node --no-warnings bin/cli.mjs cancel <localId>
node --no-warnings bin/cli.mjs resume DemoAccount
node --no-warnings bin/cli.mjs pause --reason "临时维护"
node --no-warnings bin/cli.mjs resume-queue
node --no-warnings bin/cli.mjs retry-failed [--account DemoAccount]

# 5. 作品可见性管理（1 公开 / 2 好友 / 3 仅自己可见）
node --no-warnings bin/cli.mjs visibility --account DemoAccount --post-id 7000000000000000001 --visible 3

# 6. 评论管理
node --no-warnings bin/cli.mjs comments sync --account DemoAccount
node --no-warnings bin/cli.mjs comments list --account DemoAccount --reply-state unreply
node --no-warnings bin/cli.mjs comments summary --account DemoAccount
node --no-warnings bin/cli.mjs comments post --account DemoAccount --post-id 7000000000000000001 --content "欢迎留言交流"
node --no-warnings bin/cli.mjs comments reply --account DemoAccount --comment-id 7100000000000000001 --content "感谢支持"
node --no-warnings bin/cli.mjs comments like --account DemoAccount --comment-id 7100000000000000001
node --no-warnings bin/cli.mjs comments delete --account DemoAccount --comment-id 7100000000000000001
```

---

## 安全与合规边界

1. **仅本地回环访问**：HTTP 服务默认严格绑定 `127.0.0.1`，所有写接口与 `/mcp` 强制使用 `timingSafeEqual` 校验随机生成的 Bearer Token，不向公网暴露。
2. **发片节流、队列并发与自动熔断保护**：默认 `maxConcurrency=1` 串行队列（可按需调至 2–3 路跨账号并发，同账号永远串行加锁），默认开启 60s + 0~15s 随机抖动与多号轮转交错；仅在确认未点击发布（`sentinelPresent === false`）时才按退避自动重试，连续 3 条异常失败自动熔断暂停，绝不盲目重试导致重复发布。
3. **挂车锚点强校验**：挂车发片在点击发布后通过 CDP 核验服务端回包与商品锚点，一旦发现未成功挂车立即标记失败并冻结对应账号队列，防止连续异常发布。
4. **严禁绕过验证码 / 风控**：本工具**不包含**任何滑块破解、验证码自动打码或反风控绕过代码。遇到扫码登录、短信验证或滑块风控时，自动暂停任务并通过 EGO 窗口交接人工处理。
5. **评论置顶能力边界说明**：抖音网页端及创作者中心目前未开放评论置顶写接口（仅移动端 App 支持），因此不伪造置顶写操作；但已完整支持读取评论现有置顶状态（`isTop`）以及批量发评时的 `skipHasTop` 自动跳过。
6. **最小化隐私存储**：本地仅缓存作品与评论业务字段，入库前自动剥离评论 IP 属地字段，且绝不导出或同步浏览器 Cookie。

---

## 测试

```bash
node --no-warnings --test test/*.test.mjs
```

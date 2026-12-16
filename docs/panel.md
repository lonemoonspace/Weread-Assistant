## Web 面板说明

> 已完成：登录（密码或 passkey，可关闭密码登录）、会话、修改密码、反向代理支持，全局设置、默认配置与账号管理接口，运行队列（立即运行、仅登录、停止、运行日志、实时推送），按账号的调度规则与定时运行，运行历史、按天统计、打卡日历与挑战进度、统计页、按保留策略清理，Selenium 状态与 noVNC 链接，以及完整的页面。

### 启动

```bash
docker compose up -d                 # 启动面板（app，镜像中带浏览器），面板映射到 127.0.0.1:26868
node src/cli.js                      # 本地开发：不带参数即启动面板
PANEL_PORT=30000 node src/cli.js panel
```

镜像默认命令就是启动面板。首次启动且未设置 `PANEL_PASSWORD` 时，面板随机生成一个 16 位密码，只在标准输出（`docker logs`）中打印一次，不写入 `panel.log`：

```bash
docker compose logs app | grep 面板初始密码
```

阅读配置、通知与调度都在面板中设置，不再支持按环境变量运行阅读。

### 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PANEL_PORT` | `26868` | 监听端口，1–65535；选用不常见端口，避开常被占用的 8080 等端口。只能通过环境变量设置，与镜像健康检查读取同一个值 |
| `PANEL_HOST` | `0.0.0.0` | 监听地址 |
| `PANEL_PASSWORD` | 空 | 面板密码，至少 8 位（不足时拒绝启动）；设置后以它为准，界面中不能修改 |
| `PANEL_FORCE_PASSWORD_LOGIN` | `false` | 应急恢复：在设置中关闭了密码登录、又用不了 passkey 时设为 `true` 并重启，临时允许用密码登录（不修改设置），处理完后删掉。见下文“关闭密码登录” |
| `PANEL_BASE_PATH` | `/` | 部署在反向代理子路径下时设置，例如 `/weread/` |
| `PANEL_TRUST_PROXY` | `false` | `true` 表示信任 1 层代理，也可填信任的代理层数 |
| `PANEL_PUBLIC_URL` | 空 | 面板的外网地址（不含用户名与密码的 http(s) 地址，例如 `https://example.com/weread/`）：扫码推送附带该账号实时页面的链接；二维码解析不出登录链接时改为推送面板链接，在面板中扫二维码截图；也决定 passkey 绑定的域名，见下文“passkey”。地址无效时拒绝启动；设置了 `PANEL_BASE_PATH` 而外网地址的路径不以它结尾时，启动日志给出提示（反向代理去掉前缀、`PANEL_BASE_PATH` 为 `/` 时外网地址带路径是正常的）；`run --account` 不读取它 |
| `PANEL_DATA_DIR` | `data` | 面板数据目录，保存 `panel.json`、`panel.log` 与各账号的数据 |
| `SELENIUM_URL` | 空 | 首次初始化全局默认配置时写入 Selenium 地址；之后以面板中的设置为准。没有设置时使用内置浏览器，并在升级后第一次启动时把全局默认配置与账号配置中旧版的 `http://selenium:4444` 清空；只执行一次（记录在 `panel.json` 的 `migrations` 中），之后在面板中填写的同一地址不会再被清空 |
| `CHROME_BIN` / `CHROMEDRIVER_PATH` | 空 | 内置浏览器的 Chromium 与 chromedriver 路径；为空时在 `PATH` 中查找（`chromium-browser`、`chromium` 等与 `chromedriver`），镜像中不需要设置 |

### 职责

| 组件 | 职责 | 关键约束 |
| --- | --- | --- |
| `src/panel/options.js` | 读取 `PANEL_*` 环境变量 | 规范化子路径、代理层数与端口；取值非法时报错退出 |
| `src/panel/settings.js` | 面板设置（时区、并发数、保留策略、noVNC 地址）的清单与校验 | 值为 null 时恢复默认 |
| `src/panel/config.js` | 运行配置的表单清单、全局默认与账号覆盖的修改、合并与密钥掩码 | 面板管理的配置项不出现在接口中 |
| `src/panel/accounts.js` | 账号增删改查 | 账号 ID 创建后不可修改；删除时默认保留数据目录；运行或排队中的账号不能删除 |
| `src/panel/runner/` | 运行队列：`index.js` 排队、并发与对外方法；`process.js` fork 阅读子进程、环境变量白名单、结束进程组、删除 Selenium 会话；`events.js` 处理子进程事件与判定结果；`view.js` 对外的运行信息、运行记录与日志脱敏 | 同一账号同时只有一个运行；并发数取面板设置，修改后立即生效 |
| `src/panel/schedules.js` | 调度规则的校验、换算为 cron 表达式、计算接下来的触发时间 | 时间按面板时区解释 |
| `src/panel/scheduler.js` | 按调度规则到点触发（croner），交给计划器加入队列 | 时区、账号启用状态或调度规则变化后重建定时任务 |
| `src/panel/planner.js` | 计划器：失败重试、调度随机延后、分段阅读、每日目标补跑、扫码后补读、晚间断签预警、启动时恢复被中断的运行与错过的调度，见下文“重试、补跑与恢复” | 待办保存在 `planner.json`，重启不丢；时钟经参数注入，单元测试不需要真的等待 |
| `src/official/api.js` | 微信读书官方 API 客户端：统一网关、`skill_version`、Bearer 鉴权，`errcode` 与 HTTP 错误归类（API Key 无效、网络、接口出错、格式不对），HTTP 499、500、502、503、504 与连接失败时重试 2 次 | 只读；错误信息中的 API Key 替换为掩码；响应体上限 16 MB |
| `src/official/notes.js` | 用官方 API 读取笔记本概览、一本书的划线（`/book/bookmarklist`）与想法（`/review/list/mine`），按章节整理并渲染为 Markdown | 想法按 `range` 挂到对应划线下；对不上的想法单独成条，没有章节的放在“书评与其他想法” |
| `src/panel/notes.js` | 笔记同步：每天到 `notesSyncAt` 自动同步一次，也可手动同步；保存到账号数据目录的 `notes/` | 只重新读取最近笔记时间或数量有变化的书；同一账号同一时间只同步一次 |
| `src/panel/journal.js` | 读书日记：把已同步的笔记摊平、按面板时区的日期分组翻页，统计笔记日历、本月数字、连续天数与往年今天 | 纯函数，只读本地已同步的笔记，不请求微信读书 |
| `src/official/report.js` | 每周阅读报告：`/readdata/detail`（`mode=weekly`）读取某一周与前一周，统计这一周新增的笔记，渲染为通知正文 | 时长字段一律按秒处理（官方 Skill 的口径） |
| `src/panel/reports.js` | 每周一到 `weeklyReportAt` 之后推送上周的阅读报告；预览与立即发送 | 已发送的周记在 `reports.json`，重启不重复 |
| `src/panel/http/routes/official.js` | 官方 API 相关接口（测试 API Key、笔记同步与读取、每周阅读报告） | 网关地址可由面板选项 `officialApi` 替换，测试时指向 `scripts/fixtures/mock-official.js` |
| `src/panel/split.js` | 分段阅读的设置校验与一天各段的排法（段数、长度、开始时间随机，段间隔 30 分钟） | |
| `src/panel/retry.js`、`src/panel/goal.js` | 重试规则（哪些运行、哪些失败、间隔）；每日目标的校验、按挑战的建议值与检查时间太晚时的提示 | |
| `src/panel/runs.js` | 运行目录与运行记录（`meta.json`）的读写，启动时标记中断 | 运行 ID 与账号 ID 校验格式后才拼接路径 |
| `src/panel/history.js` | 运行历史的读取、按保留策略清理 | 运行记录（`meta.json`）永久保留 |
| `src/panel/stats.js` | 按天统计（内存中的按天聚合缓存）、连续打卡、打卡日历、挑战进度与统计页数据 | 按面板时区统计；口径为本工具的运行记录，非微信读书官方数据。挑战设了校准时，校准日（含）之前用 App 中的数字，之后用运行记录；已漏打卡天数在校准范围内按“已过完的天数 − 校准的打卡天数”算 |
| `src/panel/challenge.js` | 阅读挑战（月卡、年卡）的规则与设置校验 | |
| `src/shared/local-browser.js` | 查找内置浏览器（Chromium 与 chromedriver），读取版本 | 返回值与 Selenium 状态格式相同；找不到或无法运行时为 `unreachable` 并附带原因 |
| `src/shared/selenium.js` | 查询 Selenium 的 `/status`：是否就绪、已用/总会话数；面板“自动阅读”页与阅读子进程的运行日志共用 | 先 `/status`，不是 Selenium 状态时再试 `/wd/hub/status`；3 秒超时（整个请求的时限，含读取响应体，响应体不超过 1 MB）；展示的地址去掉其中的用户名与密码 |
| `src/reader/worker.js` | 阅读子进程入口：经 IPC 接收配置、上报事件，收到 SIGTERM 时关闭浏览器后退出 | 只由面板启动，见 `docs/reader.md` |
| `src/panel/store.js` | `panel.json` 读写 | 串行写入、先写临时文件并刷到磁盘再重命名、权限 0600；每次修改前把上一版保存为 `panel.json.bak`；启动时把已有文件的权限收紧为 0600，改不了时拒绝启动；文件无法解析或结构不对（例如 `accounts` 不是数组、`settings` 不是对象）时视为损坏，另存为 `panel.json.corrupt-<时间>`（只保留最近 3 份）并从上一版恢复，`panel.json` 不见了而上一版还在时同样从上一版恢复，上一版也不可用时拒绝启动（重置面板需同时删除 `panel.json` 与 `panel.json.bak`）；补齐缺少的部分（旧文件自动升级） |
| `src/panel/auth.js` | 密码哈希、会话、登录限速、修改密码、二次验证 | 密码以 scrypt 哈希保存；会话只保存令牌哈希，写入 `sessions.json`（`src/panel/session-file.js`），面板重启后恢复，见“安全”中的“会话持久化”；passkey 登录与二次验证的失败同样计入登录限速 |
| `src/panel/tokens.js` | API 令牌：新建（权限、账号、有效期）、列出、删除、校验 | `panel.json` 的 `auth.tokens` 中只存 SHA-256 哈希；最近使用时间最多每小时写回一次 |
| `src/panel/agent.js` | 令牌可以调用的操作（`api/v1` 与 MCP 共用）：检查权限与账号，返回挑选过的字段 | 不返回配置、密钥、cookies、登录链接与截图 |
| `src/panel/http/token-auth.js`、`src/panel/http/routes/v1.js` | `Authorization: Bearer` 认证与 `api/v1` 接口 | 不使用 cookie，不需要 `X-WA-Request`；同一 IP 15 分钟内认证失败 20 次后暂停 |
| `src/panel/mcp.js`、`src/panel/http/routes/mcp.js` | MCP 服务端（Streamable HTTP，无状态、只返回 JSON）：初始化、按令牌权限列出工具、调用工具 | 工具调用交给 `agent.js`；带 `Origin` 时只接受同源；不提供 SSE 流 |
| `src/panel/passkeys.js` | passkey（WebAuthn）的添加、登录与二次验证校验、改名、删除（@simplewebauthn/server） | 域名与地址只取自 `PANEL_PUBLIC_URL`，不信任请求的 Host；challenge 一次有效（登录用的自带过期时间与 HMAC，不在服务端保存）；`panel.json` 中只保存公钥；密码登录关闭时不能删除最后一个可用的 passkey |
| `src/panel/server.js` | 组装 Express 应用（中间件与各组接口的挂载顺序）、启动与停止面板 | 挂载顺序决定哪些接口需要登录：页面 → 不需要登录的认证接口 → 要求登录 → 其余接口 → 404 |
| `src/panel/http/security.js` | 安全响应头与 CSP、`csrfGuard`、会话 cookie 的读写与 HTTPS 判断 | 统一安全响应头；修改类请求校验自定义请求头 |
| `src/panel/http/session.js` | 识别会话、要求登录、二次验证、认证失败的统一响应、密码登录状态 | |
| `src/panel/http/routes/` | 按功能分组的接口：`pages`（健康检查、静态资源与页面）、`auth`、`settings`、`accounts`、`runs`、`events`，每个文件返回一个 Express Router | 接口列表见下文 |
| `src/panel/startup.js` | 启动时的迁移与提示：旧 Selenium 地址迁移、passkey 与密码登录的可用性提示 | |
| `src/panel/healthcheck.js` | 镜像 `HEALTHCHECK` 使用 | 请求 `<子路径>healthz` |
| `src/panel/public/` | 登录页与面板页面（`index.html` + `assets/app/`），见下文“页面” | 不使用内联脚本与样式；第三方文件在 `assets/vendor/`，版本与校验值见其中的 README |

### 接口

| 方法与路径（相对子路径） | 鉴权 | 说明 |
| --- | --- | --- |
| `GET healthz` | 否 | 返回 `{"status":"ok"}` |
| `GET /` | 是 | 未登录时 302 到 `login` |
| `GET login` | 否 | 登录页；已登录时 302 到 `./` |
| `POST api/auth/login` | 否 | `{ password }`；成功 204 并下发会话 cookie，密码错误 401，被限速 429（带 `Retry-After`，响应体中的 `retryAfter` 为同一秒数；这次失败触发锁定时 401 也带上二者）；密码登录关闭时 403 `password_login_disabled`（不校验密码，不计入限速） |
| `GET api/auth/methods` | 否 | 登录页可用的登录方式：`{ password, passkey: { available, origin? } }`，`password` 为实际是否允许密码登录；不透露添加了哪些 passkey |
| `POST api/auth/passkey/options` | 登录：否；二次验证：是 | `{ purpose: "login" \| "reauth" }`：passkey 登录或二次验证的参数（含 challenge）；登录被限速时 429，passkey 不可用时 409 `passkey_unavailable` |
| `POST api/auth/passkey/login` | 否 | `{ response }`：浏览器返回的 passkey 结果；成功 204 并下发会话 cookie，校验失败 401 `passkey_failed`（计入登录限速；不是当前域名下已添加的 passkey 时不计入，日志每分钟最多记一条），被限速 429 |
| `GET api/auth/session` | 是 | 返回版本号、密码是否来自环境变量、最短密码长度、passkey 是否可用及其地址 `passkey`、当前会话的登录方式 `method`（`password` 或 `passkey`）、二次验证的有效期 `verifiedUntil` 与所用方式 `verifiedBy`（已过期都为 null），以及密码登录的状态 `passwordLogin`：`{ enabled, active, forced, reason }`（见下文“关闭密码登录”）与当前会话以外仍然有效的会话数 `otherSessions` |
| `POST api/auth/reauth` | 是 | 二次验证：`{ password }` 或 `{ passkey }`（浏览器返回的 passkey 结果）；成功 204，之后 5 分钟内可以添加、删除 passkey 与切换密码登录；失败 400 `wrong_password` / `passkey_failed`（计入登录限速，这次失败触发锁定时带 `retryAfter`），被限速 429；密码登录关闭时只接受 passkey，提交密码返回 403 `password_login_disabled` |
| `GET api/auth/passkeys` | 是 | `{ passkey, passkeys }`：每个 passkey 的 ID、名称、添加与最近使用时间、是否已同步备份 `backedUp`、在当前域名下是否可用 `usable`；不返回公钥 |
| `POST api/auth/passkeys/options` | 是，需二次验证 | 添加 passkey 的参数；最多 20 个，已满 409 `too_many_passkeys`；5 分钟内没有登录或二次验证过时 403 `reauth_required` |
| `POST api/auth/passkeys` | 是，需二次验证 | `{ name?, response }`：校验并保存，成功 201 `{ passkey }`；校验失败 400 `passkey_failed`，已添加过 409 `passkey_exists`；名称 1–64 个字符，不能含换行、控制字符与文字方向控制符，不填时为“passkey 日期” |
| `PATCH api/auth/passkeys/:id` | 是，需二次验证 | `{ name }`：改名，名称规则同添加；不存在 404 `passkey_not_found`；5 分钟内没有登录或二次验证过时 403 `reauth_required` |
| `DELETE api/auth/passkeys/:id` | 是，需二次验证 | 删除 passkey，用它登录的其他会话立即失效（当前会话保留）；不存在 404；密码登录在设置中关闭时，不能删除当前域名下最后一个可用的 passkey，返回 409 `last_passkey` |
| `PATCH api/auth/password-login` | 是，需二次验证 | `{ enabled }`：在设置中打开或关闭密码登录，返回 `{ passwordLogin }`。关闭要求当前域名下有可用的 passkey（否则 409 `no_usable_passkey`），并且 5 分钟内用 passkey 验证过（否则 403 `reauth_required`，带 `method: "passkey"`）；关闭后其他用密码登录的会话立即失效（当前会话保留）。打开只要求 5 分钟内验证过 |
| `POST api/auth/logout` | 是 | 注销当前会话 |
| `GET api/tokens` | 是 | API 令牌列表（不含哈希）与可选的权限 `{ scopes, tokens }` |
| `POST api/tokens` | 是，需二次验证 | `{ name, scopes, accounts?, expiresInDays? }` 新建令牌，201 返回 `{ token, info }`，`token` 只在这里返回一次；`accounts` 为 null 或不填表示全部账号 |
| `DELETE api/tokens/:id` | 是 | 删除令牌，立即失效 |
| `POST api/auth/logout-others` | 是，需二次验证 | 退出其他设备：结束当前会话以外的所有会话（含实时推送连接），返回 `{ ended }`；5 分钟内没有登录或二次验证过时 403 `reauth_required` |
| `POST api/auth/password` | 是 | `{ current, next }`；成功后所有会话失效，并为当前请求下发新会话；密码来自环境变量或密码登录关闭时返回 409（`password_from_env` / `password_login_disabled`）。多个请求依次处理，后到的请求按新密码校验 |
| `GET api/schema` | 是 | 表单清单：配置分组、运行配置字段（类型、可选值、范围、是否密钥、是否只能在账号中设置 `accountOnly`）、面板设置字段。`accountOnly` 的项（微信读书 API Key）在全局默认中不显示，`PATCH api/settings` 的 `defaults` 中提交时 400 |
| `GET api/settings` | 是 | `{ settings, defaults }`：面板设置与全局默认运行配置（密钥为掩码） |
| `PATCH api/settings` | 是 | `{ settings?, defaults? }`：只修改提交的项；任一项非法时返回 400 且整个请求不生效 |
| `GET api/accounts` | 是 | 账号列表，含是否已有 cookies、调度规则（带接下来的触发时间）、下一次定时运行时间 `nextRunAt`、挑战设置 `challenge`、今天的阅读分钟数 `today`（`{ date, minutes, checkedIn }`）与最近一次运行 `lastRun` |
| `POST api/accounts` | 是 | `{ id, name? }`；成功 201，ID 已存在 409，ID 或名称非法 400；同时创建账号数据目录 |
| `GET api/accounts/:id` | 是 | `{ account, challengeProgress, effective, profile }`：账号、本轮挑战进度（未设置挑战时为 null）、实际生效的运行配置与浏览器资料目录 `{ exists, broken, bytes }`（`broken` 为是否有重置时留下的 `profile.broken`，`bytes` 含它；大小统计要遍历目录，结果按资料目录、`Default/` 与 `profile.broken` 的修改时间缓存，目录有变化或超过 5 分钟后重新统计） |
| `PATCH api/accounts/:id` | 是 | `{ name?, enabled?, overrides?, challenge? }`；ID 不可修改；`challenge` 为 `{ type: "month" \| "year", startDate: "YYYY-MM-DD", calibration? }` 或 null。`calibration` 为可选的校准 `{ asOf: "YYYY-MM-DD", minutes, checkedDays }`：截至 `asOf`（含，须在本轮挑战之内且不晚于今天；`panel.json` 中无效的校准加载时去掉）微信读书 App 中显示的累计分钟数与打卡天数（不超过开始日期到 `asOf` 的天数），null 或不填表示不校准 |
| `GET api/accounts/:id/schedules` | 是 | `{ timezone, enabled, nextRunAt, nextRunJitterMinutes, schedules }`：每条规则带 `description` 与接下来 5 次触发时间 `nextRuns`；`nextRunJitterMinutes` 为下次运行那条规则的随机延后分钟数 |
| `PUT api/accounts/:id/schedules` | 是 | `{ schedules: [...] }`：整体替换账号的调度规则，保存后立即生效；任一条非法时返回 400，`message` 指出第几条规则与原因，整个请求不生效 |
| `GET api/accounts/:id/goal` | 是 | 每日目标：`{ timezone, goal, suggestedMinutes, warning, today, planned }`。`goal` 为 `{ enabled, minutes, checkAt }` 或 null；`suggestedMinutes` 为按挑战折算的每天分钟数：挑战进行中或未开始时为剩余天数平均每天还需读的分钟数（含校准，向上取整到 5 分钟，5–1440 分钟），已结束时按规则平均（月卡 60、年卡 50），没有挑战时为 null；`warning` 为检查时间太晚、补不满目标时的提示；`today` 同账号列表；`planned` 为计划器中的待办与今天的补跑次数 `{ pending, catchups: { count, max, blocked, waitingLogin } }`（`blocked` 为手动停止了自动运行、当天不再补跑；`waitingLogin` 为自动运行等待扫码超时，下次运行成功后补读） |
| `GET api/accounts/:id/notes` | 是 | 笔记同步状态与书单：`{ configured, running, syncedAt, lastError, lastErrorAt, totalBookCount, totalNoteCount, books }`，书单按最近笔记时间倒序，已经没有笔记的书（`removed`）排在最后 |
| `POST api/accounts/:id/notes/sync` | 是 | 开始同步笔记，返回 202 与同步状态；已经在同步时不重复开始；没有配置 API Key 时 400 |
| `GET api/accounts/:id/reports/weekly` | 是 | 预览上周的阅读报告：`{ ok: true, weekStart, weekEnd, text }`，失败时 `{ ok: false, kind, error }`；没有配置 API Key 时 400 |
| `POST api/accounts/:id/reports/weekly/send` | 是 | 生成上周的报告并立即发送到账号的通知渠道（不看 `notifyOnWeeklyReport` 开关），返回同上；没有配置 API Key 或没有启用任何通知渠道时 400 |
| `GET api/accounts/:id/notes/search` | 是 | `?q=`（最多 100 个字）在已同步的划线与想法中搜索，不区分大小写：`{ hits: [{ bookId, title, chapter, text, reviews }], truncated }`，最多 100 条 |
| `GET api/accounts/:id/notes/journal` | 是 | 读书日记：已同步的笔记按记下的日期（面板时区）倒序分组，不含在微信读书中已经删光笔记的书（与每周报告一致，书库中作为备份保留），`{ synced, today, days: [{ date, weekday, daysAgo, books, items: [{ id, bookId, title, author, chapter, text, reviews, createTime, date }] }], next, total }`，每页至少 40 条且同一天不拆开；`?before=YYYY-MM-DD` 取这一天之前的下一页（`next` 为空时没有更多），不是存在的日期时 400。第一页另有 `heat`（最近 12 周每天的 `{ date, notes, level }`，今天之后 `notes` 为 null）、`stats`（`monthNotes`、`monthBooks`、`streak`：截至今天连续有笔记的天数，今天还没有时从昨天算起）与 `onThisDay`（往年同月同日的笔记，最多 3 条，带 `yearsAgo`）。摊平后的笔记按账号缓存在内存中，同步后与时区变化后重建 |
| `GET api/accounts/:id/notes/markdown` | 是 | 下载全部书的 Markdown，合成一份（`<账号名称>的笔记.md`）；还没有同步过时 404 |
| `GET api/accounts/:id/notes/books/:bookId/markdown` | 是 | 下载一本书的 Markdown；没有时 404 |
| `GET api/accounts/:id/notes/books/:bookId` | 是 | 一本书按章节整理后的划线与想法：`{ book, syncedAt, chapters, general }`；没有同步过时 404 |
| `POST api/accounts/:id/official/test` | 是 | 用账号配置中的微信读书 API Key 读取笔记本概览的第一页：成功时 `{ ok: true, totalBookCount, totalNoteCount, upgradeInfo }`，失败时 `{ ok: false, kind, error }`（`kind` 为 `key`、`network`、`api` 或 `format`）；没有配置 API Key 时 400 |
| `GET api/accounts/:id/split` | 是 | 分段阅读：`{ timezone, split, gapMinutes, today, plan }`。`split` 为 `{ enabled, minutes, from, to, minSegment, maxSegment }` 或 null；`gapMinutes` 为相邻两段的最小间隔；`today` 同账号列表；`plan` 为今天排好的各段 `{ date, segments: [{ at, minutes, status }] }`（`status` 为 `planned`、`started`、`skipped` 或 `cancelled`），没有时为 null |
| `PUT api/accounts/:id/split` | 是 | `{ split: { enabled?, minutes, from, to, minSegment, maxSegment } \| null }`：保存分段阅读，`minutes` 为 1–1440，`from`、`to` 为 `HH:MM`（面板时区，`to` 晚于 `from`，不跨零点），`minSegment`、`maxSegment` 为 5–240 且前者不大于后者；按每段最长与段间隔在时段内排不下 `minutes` 时返回 400 并说明最多能读多少。null 表示不使用。保存后立即按新设置重新排今天剩下的段；返回同上 |
| `PUT api/accounts/:id/goal` | 是 | `{ goal: { enabled?, minutes, checkAt } \| null }`：保存每日目标，`minutes` 为 1–1440，`checkAt` 为 `HH:MM`（面板时区），null 表示不设置；返回同上 |
| `DELETE api/accounts/:id/profile` | 是 | 重置浏览器资料：删除账号的 `profile/` 与 `profile.broken/`，返回 `{ profile }`；下次运行从 cookies.json 恢复登录；账号正在运行或排队时 409 `account_busy` |
| `POST api/backup/export` | 是，需二次验证 | `{ includeSecrets?, includeCookies?, passphrase? }`：返回备份文件（JSON，带 `Content-Disposition` 文件名），见下文“备份与迁移”；包含密钥或登录状态而没有至少 8 位的备份密码时 400 `backup_passphrase_required` |
| `POST api/backup/import` | 是，需二次验证 | `{ mode: "preview" \| "apply", backup, passphrase?, options? }`：`preview` 返回 `{ preview }`，不写入；`apply` 写入并返回 `{ preview, applied: true, copy }`。请求体上限 2MB（其他接口 10KB）。不是备份文件 400 `backup_invalid`，版本更新 400 `backup_too_new`，备份密码错误或文件被改动 400 `backup_decrypt_failed` |
| `POST api/schedules/preview` | 是 | `{ schedules: [...] }`：校验并返回每条规则接下来的触发时间，不保存，供填写表单时预览 |
| `DELETE api/accounts/:id` | 是 | `{ deleteData? }`，可以不带请求体；默认只从面板移除，`deleteData: true` 时同时删除账号数据目录与运行记录（先把两个目录移开，保存成功后再删除；移开失败时返回 500 `delete_data_failed`，账号与数据保持原样）；账号正在运行或排队时返回 409 `account_busy` |
| `POST api/accounts/:id/runs` | 是 | `{ mode? }`，`read`（默认）或 `login`（仅登录），可以不带请求体；加入队列后返回 202 与运行状态；账号不存在 404，已停用 409 `account_disabled`，已在运行或排队 409 `run_active` |
| `POST api/accounts/:id/stop` | 是 | 停止账号当前的运行：排队中的直接取消，进行中的结束子进程；返回 202 与运行状态；没有运行时 404 `run_not_active` |
| `POST api/notifications/test` | 是 | `{ accountId? }`：按账号的实际配置（不提供时按全局默认配置）向已配置的 Bark、ntfy、邮件各发送一条测试通知，不受事件开关影响；返回 `{ results: [{ channel, ok }] }`，没有配置任何渠道时为空数组 |
| `GET api/runs` | 是 | 排队中与进行中的运行，按加入队列的顺序，每个运行带最近 200 行日志 |
| `GET api/selenium/status` | 是 | 全局默认配置与各账号实际使用的内置浏览器或每个 Selenium 地址的状态与会话数，见下文“Selenium 状态与 noVNC” |
| `GET api/accounts/:id/runs` | 是 | 运行历史，最新的在前：`{ runs, nextBefore }`；`?limit=`（1–100，默认 20）、`?before=<nextBefore>` 翻页；`?date=YYYY-MM-DD` 时只列出面板时区中当天及以前排队的运行（统计页点热力图的某一天跳到这里）；后面没有记录或只剩读不出来的记录时 `nextBefore` 为 null。每条为运行记录加 `hasLog` 与截图文件名 `screenshots` |
| `GET api/accounts/:id/runs/:runId` | 是 | `{ run }`：运行记录、截图文件名与按天拆分的阅读分钟数 `minutesByDate` |
| `GET api/accounts/:id/runs/:runId/screenshots/:name` | 是 | 截图（`image/png`），运行中也可读取最新的截图；文件名只接受 `screenshot-<分钟>.png` 与出错时的 `error.png`（0.1.0 的旧记录中还可能有发邮件时留下的 `screenshot.png`，同样可读取） |
| `GET api/accounts/:id/login-qr` | 是 | 账号正在等待扫码时，这次运行保存的二维码截图（`image/png`，只含二维码的 `login-qr.png` 优先，没有或比整页截图旧时为整页 `login.png`）；没有等待扫码或截图早于这次运行时 404。二维码解析不出登录链接时页面用它代替本地生成的二维码 |
| `GET api/accounts/:id/runs/:runId/log` | 是 | 运行日志（`text/plain`）；`?download=1` 时作为附件下载；超过保留天数被清理后返回 404 |
| `GET api/accounts/:id/calendar` | 是 | 打卡日历，`?month=YYYY-MM`（默认本月）：每天的阅读分钟数与是否打卡、今天、本月合计与本轮挑战进度，见下文 |
| `GET api/stats` | 是 | 统计页数据，`?account=<账号 ID 或 all>`（默认 all）、`?days=30\|90\|365`（趋势与运行情况的天数，默认 30），见下文“统计页” |
| `GET api/events` | 是 | 实时推送（SSE），见下文 |

接口返回的错误为 `{ error, message }`，`message` 可直接展示给用户。

### 页面

面板页面免构建：Vue 3（包含模板编译器的 ES 模块版本）、Pico.css 与 qrcode-generator 放在 `assets/vendor/`，页面代码是 `assets/app/` 下的 ES 模块，地址使用 hash 路由（`#/accounts/me/live`），部署在子路径下时相对路径始终正确。

页面以笔记为主：顶栏是“日记 / 书库 / 报告 / 设置”（手机宽度下固定在屏幕底部，图标加文字），右侧是当前账号的打卡小圆点（已打卡、运行中或未打卡，点击进入该账号的实时页面）与账号菜单（切换日记与书库显示的账号、账号配置、新建账号、外观、退出登录）。当前账号与外观保存在浏览器的 localStorage 中（`wa-account`、`wa-theme`），没有选过时用第一个启用的账号。打开设置中某个账号的页面时当前账号随之切换；在账号页中从菜单切换账号会打开新账号的同一页面，书库中地址带着一本书（`#/library/<bookId>`）时切换账号回到书单；宽屏下随后打开新账号书单中的第一本。外观有浅色（暖白纸色底）与深色（夜读配色）两套，默认跟随系统；`assets/theme.js` 在页面渲染前按保存的选择设置 `data-theme`，避免闪烁。只使用系统自带的字体，不加载网络字体。自动阅读与各账号的运行、调度、配置都在“设置”中；有账号需要扫码登录时，其他页面顶部提示并链接到该账号的实时页面。

| 页面 | 地址 | 内容 |
| --- | --- | --- |
| 登录 | `login` | 面板密码登录；passkey 可用且页面在 `PANEL_PUBLIC_URL` 的地址上打开时显示“使用 passkey 登录”，在其他地址（例如内网 IP）打开时提示到哪个地址使用 passkey；密码登录关闭时只显示 passkey 按钮，用不了 passkey 时说明应急恢复的办法 |
| 读书日记 | `#/` | 首页。当前账号的划线与想法按记下的日期（面板时区）排成时间线：每天一组（日期、“今天 · 在 2 本书里记了 3 条”），每条显示书名（点击打开书库中的这本书）、划线、想法与章节，“更早的笔记”翻页；标题旁显示当前账号的名称，下面是本月笔记数、连续记笔记天数与总数；API Key 已清除时说明这里是之前同步的内容，最近一次同步失败时显示原因。已经删光笔记的书不出现在日记与统计中。右侧（窄屏时只在时间线前显示往年今天）：往年今天（往年同月同日的笔记，最多 3 条）、笔记日历（最近 12 周每天的笔记条数，5 档颜色）与本月记过的书、导出全部笔记（窄屏时在书库的书单下方“下载全部 Markdown”）。没有配置 API Key 时说明到账号配置中填写；没有账号时引导新建账号 |
| 书库 | `#/library`、`#/library/<bookId>` | 当前账号的笔记。宽屏时三栏：书（封面色块、作者、笔记条数、最近笔记时间，可按最近笔记 / 笔记最多 / 书名排序，已没有笔记的书标出并排在最后）\| 章节（每章条数，书评与其他想法单独一项）\| 笔记（划线用衬线大字与荧光笔底色，想法放在浅色框中；“复制全部 / 复制本章”与“下载 Markdown”）。地址中没有指定书时打开书单第一次显示时排在第一的书，之后同步完成或改变排序时不会换成别的书；同步后选中的章节没有了时回到“全部”。窄屏时先是 3 列封面网格，点开一本书后章节横向排列。搜索框同时按书名、作者筛选书单，并在划线与想法中搜索（标出关键词；点搜索结果中的书名或书单中的书时清空搜索并打开这本书）。书单下方是同步状态（上次同步时间、最近一次失败的原因）、“立即同步”与“下载全部 Markdown”。标题旁显示当前账号的名称与书数。没有配置 API Key 时说明到账号配置中填写；没有账号时引导新建账号。旧地址 `#/accounts/<id>/notes[/<bookId>]` 切换到该账号后跳到这里 |
| 报告 | `#/stats`、`#/stats/<id>` | 全部账号或某个账号：连续打卡天数与最长记录，本周、本月、今年累计与打卡天数，近 30 天日均；近 30 / 90 / 365 天每日分钟柱状图（标出每日目标线与未打卡的日子）；最近一年热力图（手机宽度下最近半年，可横向滚动，点有阅读的日子跳到当天的运行历史）；运行情况；设置了挑战时显示挑战进度 |
| 设置 · 自动阅读 | `#/settings`、`#/settings/reading` | 左侧是设置的分组，自动阅读下列出各账号（点击进入账号页面）。顶部浏览器状态（内置浏览器的版本，或 Selenium 是否就绪、已用/总会话数；不可用时的提示与处理办法）与 noVNC 链接；需要扫码的账号置顶并直接显示二维码；运行队列；每个账号一张卡片：运行状态或上次运行结果、今天的阅读分钟与是否打卡、连续打卡天数（点击进入该账号的统计）、下次运行时间、立即运行 / 仅登录 / 停止 |
| 账号 · 实时 | `#/accounts/<id>/live` | 状态、“正在读《书名》第 23/68 分钟”与进度条、二维码与“复制登录链接”、最新截图、实时日志；运行进行中且设置了 noVNC 地址时显示查看浏览器画面的链接 |
| 账号 · 历史 | `#/accounts/<id>/history`、`#/accounts/<id>/history/<YYYY-MM-DD>` | 运行列表（带日期时只显示当天及以前的）（开始时间、时长、触发方式、结果、阅读分钟），展开查看日志与截图，下载日志，加载更多 |
| 账号 · 打卡日历 | `#/accounts/<id>/calendar` | 按月显示每天的阅读分钟与打卡状态（已打卡、不足 5 分钟、今天未打卡高亮），本月合计；挑战进度与设置 |
| 账号 · 调度 | `#/accounts/<id>/schedules` | 编辑多条规则（每天固定时间 / 每 N 小时 / cron），单独启停，预览接下来的运行时间，保存后立即生效；可选的分段阅读（每天多少分钟、时段、每段长短，显示今天排好的各段与状态）；每日目标。“设置 › 自动阅读”的“待办”包括今天下一段分段阅读 |
| 账号 · 配置 | `#/accounts/<id>/config` | 名称与启用状态；运行配置的每一项可“继承全局”或“单独设置”；发送测试通知；删除账号（可选同时删除数据） |
| 新建账号 | `#/accounts/new` | 账号 ID 与名称，创建后进入账号页面并提示扫码 |
| 设置 · 面板与默认配置 | `#/settings/general` | 面板设置（时区、并发数、保留策略、noVNC 地址，填写 noVNC 地址时显示安全提示）；全局默认配置与测试通知 |
| 设置 · 登录与安全 | `#/settings/security` | 登录方式：passkey 列表（添加、改名、删除，在当前域名下不可用的标出）、“允许用面板密码登录”开关（关闭前确认后果并用 passkey 验证；设置中关闭而实际仍允许时说明原因）与修改面板密码（密码登录关闭时隐藏）；API 令牌（新建时选择权限、账号与有效期，令牌只显示一次；列表显示最近使用与过期时间，可以删除） |
| 设置 · 备份与迁移 | `#/settings/backup` | 导出与导入备份；关于 |

| 规则 | 说明 |
| --- | --- |
| 时间显示 | 按面板设置中的时区显示，与调度、统计一致 |
| 实时推送 | 连接 `api/events`，断开时页面顶部提示，浏览器自动重连并以重连后的完整状态为准；断线期间结束的运行（重连后的完整状态中已没有它）从接口取回最终记录与日志，实时页面仍显示它的结果；会话失效时回到登录页 |
| 二维码 | 由登录链接在浏览器本地生成（不经过第三方服务）；手机上可复制登录链接发到微信中打开，非 HTTPS 访问时浏览器不允许写剪贴板，改为显示链接供手动复制 |
| 密钥 | 表单中只显示“已设置 / 未设置”，留空表示不修改，点“清除”删除 |
| 手机 | 390px 宽度下各页面没有横向滚动；表格在自身区域内横向滚动 |
| 二次验证 | 添加、改名、删除 passkey 或切换密码登录时接口返回 403 `reauth_required` 则弹出“确认身份”对话框，用 passkey 或面板密码验证后自动重试；关闭密码登录、或密码登录已关闭时只提供 passkey；取消时不做修改 |
| CSP | 面板主页面在浏览器内编译模板，需要 `'unsafe-eval'`，只对该页面放开（登录页、接口与静态文件不放开）。模板只写在 `assets/app/` 的脚本中，不使用 DOM 模板，不用 `v-html` 渲染内容 |

### 运行队列

每次运行（立即运行、仅登录或定时触发）都 fork 一个阅读子进程 `src/reader/worker.js`。子进程经 IPC 接收本次运行的配置（账号覆盖 > 全局默认 > 内置默认，在开始运行时合并），密钥不进入子进程的环境变量。

子进程只继承以下环境变量（白名单）：`PATH`、`HOME`、`USER`、`TZ`、`TMPDIR`、`LANG`、`LANGUAGE`、`LC_*`、`NODE_OPTIONS`、`NODE_EXTRA_CA_CERTS`、`NODE_USE_ENV_PROXY`，以及 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（含小写形式），以及内置浏览器的路径 `CHROME_BIN`、`CHROMEDRIVER_PATH`。面板所在环境中的其他变量都不会传给子进程，包括 `PANEL_PASSWORD`，以及 `BARK_KEY`、`EMAIL_PASS` 等按环境变量运行时使用的配置。

每次运行在系统临时目录下新建一个单独的临时目录 `weread-run-<面板数据目录的哈希>-XXXXXX`（0700），作为子进程的 `TMPDIR`，chromedriver 与 Chromium 的临时文件都写在这里；子进程退出后删除。面板启动时删除同一数据目录上次遗留的这类目录（断电、崩溃），不影响共用同一台机器的其他面板。

| 状态 | 值 | 进入条件 |
| --- | --- | --- |
| 排队中 | `queued` | 加入队列，等待并发槽位 |
| 启动中 | `starting` | 子进程已启动，正在连接浏览器、打开首页；登录成功后、打开书之前也是这个状态 |
| 等待扫码 | `waiting-login` | 子进程上报 `login-required`；`loginUrl` 为二维码中的登录链接，二维码刷新后随之更新；`loginQrAt` 为最近一次上报的时间，`loginUrl` 为空（解析不出链接）时页面据此加载 `login-qr` 截图（两者都不写入 meta.json） |
| 阅读中 | `reading` | 子进程上报 `book-opened`；`reading-minute` 更新 `minutes`、`plannedMinutes` 与最新截图文件名 `screenshot` |
| 成功 | `success` | 子进程上报 `done` |
| 失败 | `failed` | 子进程上报 `error`（`error` 为错误信息）或 `login-timeout`（`等待扫码超时`）；子进程退出前没有上报结果（`阅读子进程异常退出（退出码 N）`）；超过运行时长上限（`运行超时，已强制结束`） |
| 已停止 | `stopped` | 在面板中停止；排队时账号被停用也记为已停止 |
| 中断 | `interrupted` | 面板停止时仍在进行或排队；面板启动时发现上次遗留的进行中记录（断电、崩溃） |

| 规则 | 说明 |
| --- | --- |
| 同一账号 | 同时只有一个排队中或进行中的运行，重复触发返回 409 |
| 并发 | 同时运行的数量取面板设置 `maxConcurrentRuns`（内置浏览器时每个运行单独启动一个浏览器；使用 Selenium 时应与它的 `SE_NODE_MAX_SESSIONS` 一致），调大后立即启动排队中的运行；先到先运行 |
| 等待扫码 | 等待扫码期间一直占用并发槽位 |
| 停止 | 先发 SIGTERM，子进程关闭浏览器后退出；15 秒内没有退出则 SIGKILL，并清理浏览器（见下一行） |
| 退出后清理浏览器 | 子进程以单独的进程组启动，内置浏览器的 chromedriver 与 Chromium 都在这个进程组中：子进程退出后向该进程组发送 SIGKILL，结束被强制结束时留下的浏览器进程（正常退出时组内已没有进程）。使用 Selenium 时，只要建立过会话就请求 Selenium 删除：被信号结束、退出码不为 0 时会话还在；正常退出时浏览器通常已经关闭（Selenium 返回 404），但关闭浏览器失败时子进程同样以退出码 0 退出。删除完成后才启动下一个排队的运行 |
| 运行时长上限 | 等待扫码时长 + 阅读时长 + 30 分钟，超过后按停止流程结束子进程并记为失败，防止 Selenium 卡住时一直占用槽位 |
| 上报结果后 | 子进程上报结果后 3 分钟内仍未退出（关闭浏览器或发送通知卡住）时结束它，结果保持不变 |
| 面板停止 | 取消排队，结束所有子进程并等待退出（最长 15 秒），这些运行记为中断；`docker-compose.yml` 中 `stop_grace_period` 设为 30 秒，留出关闭浏览器的时间 |
| 面板断开 | 面板进程意外退出时，子进程检测到 IPC 断开后关闭浏览器并退出 |

每次运行保存在 `runs/<账号 ID>/<运行 ID>/` 下。运行 ID 由精确到毫秒的 UTC 时间与随机后缀组成，例如 `20261015T063000123Z-3f9a`，按字典序即按时间排序；第 7 步之前的运行 ID 只精确到秒（`20261015T063000Z-3f9a`），同样可以读取。

| 文件 | 内容 |
| --- | --- |
| `output.log` | 子进程的标准输出与标准错误，加上面板写入的 `[PANEL]` 行（加入队列、启动、停止请求、强制结束、退出码、运行结束）。写入与实时推送前，把本次运行配置中的密钥值（Bark Key、ntfy 主题、Token 与密码、SMTP 密码，4 个字符以上）以及微信读书登录链接中的 uid 替换为 `••••••`；子进程上报的错误信息同样处理 |
| `meta.json` | `id`、`accountId`、`accountName`、`mode`、`trigger`（`manual`、`schedule`、`split`、`retry`、`catchup` 或 `resume`）、`scheduleId`、`errorKind`（失败类别：`login-timeout`、`error`、`timeout`、`crash`、`config`、`account`，其他状态为空）、`attempt`（第几次尝试，从 1 开始）、`originRunId`（重试或恢复对应的最初那次运行）、`delayedMinutes`（随机延后或补触发造成的延迟）、`status`、`queuedAt`、`startedAt`、`endedAt`、`book`、`readingStartedAt`、`minutes`、`plannedMinutes`、`screenshot`、`minuteMarks`（每一分钟阅读完成的时间，按天统计使用；接口中不返回）、`error`、`exitCode`、`exitSignal`；状态变化与每分钟进度都会更新；不保存登录链接 |
| `screenshot-<分钟>.png` | 阅读截图，子进程直接写入运行目录（按保留策略清理） |
| `error.png` | 阅读流程出错时的页面截图（浏览器还连着、不是手动停止时），同样按保留策略清理，历史页的截图中排在最后 |

### 运行历史与统计

| 规则 | 说明 |
| --- | --- |
| 当日阅读分钟 | 当天所有运行中每一分钟阅读进度的累计，失败、停止的运行已读的部分也计入；跨午夜的运行按每一分钟完成的时间拆到各自的日期 |
| 日期 | 按面板设置中的时区划分；修改时区后，历史数据按新的时区重新归属 |
| 有效打卡 | 当日阅读分钟 ≥ 5 |
| 本轮挑战 | 月卡：开始日起 30 天内打卡 29 天、累计 30 小时；年卡：365 天内打卡 360 天、累计 300 小时。进度包括第几天（`dayNumber`，未开始为 0）、状态（`not-started` / `active` / `ended`）、已打卡天数、累计分钟、已漏打卡天数（不含今天）、可漏打卡天数（月卡 1 天、年卡 5 天）、剩余天数（进行中时含今天）、还能漏几天、要达成累计时长剩余每天平均还需读的分钟数与是否达成 |
| 连续打卡 | 从今天往前连续打卡的天数；今天还没读满 5 分钟时不算中断，从昨天往前数 |
| 缓存 | 每个账号一份“日期 → 分钟数”的表，第一次用到时从运行记录建立，之后只重新读取新出现的、还没结束的和面板刚写入过的运行；时区变化时重建，删除账号时丢弃。缓存只在内存里，运行记录仍是唯一的数据来源。两年、约 2200 次运行的模拟数据首次建立约 0.15 秒。面板启动后在后台逐个账号建立（账号之间让出事件循环）；“自动阅读”页不等它：今天的分钟数在缓存建立之前只读今天附近的运行，连续打卡天数在缓存建立之后才显示 |
| 运行情况 | 只统计所选的近 30 / 90 / 365 天内已结束的运行，与概览中的本周、本月、今年（固定的日历区间）口径不同。“重试救回”只算失败后自动重试并成功的运行，重启后恢复（`resume`）的不计入 |
| 旧记录 | 第 7 步之前的运行没有逐分钟时间，按开始阅读后每分钟一条估算 |
| 口径 | 接口返回 `note`：“按本工具运行记录统计，非微信读书官方数据” |

打卡日历（`GET api/accounts/:id/calendar`）返回：

```json
{
  "timezone": "Asia/Shanghai",
  "month": "2026-10",
  "checkInMinutes": 5,
  "today": { "date": "2026-10-16", "minutes": 68, "checkedIn": true },
  "days": [{ "date": "2026-10-01", "minutes": 70, "checkedIn": true, "future": false }],
  "monthMinutes": 1036,
  "monthCheckedDays": 15,
  "challenge": { "type": "month", "label": "月卡", "startDate": "2026-10-01", "endDate": "2026-10-30", "status": "active", "dayNumber": 16, "totalDays": 30, "checkedDays": 15, "requiredDays": 29, "totalMinutes": 1036, "requiredMinutes": 1800, "missedDays": 0, "allowedMissedDays": 1, "remainingDays": 15, "missesLeft": 1, "minutesPerDayNeeded": 51, "achieved": false, "calibration": null },
  "note": "按本工具运行记录统计，非微信读书官方数据"
}
```

### 统计页

`GET api/stats?account=me&days=30` 返回（`account=all` 时 `goalMinutes` 与 `challenge` 为 null，每天的分钟数为各账号相加，任一账号打卡即算当天打卡）：

```json
{
  "account": "me",
  "accounts": [{ "id": "me", "name": "小明" }],
  "timezone": "Asia/Shanghai",
  "today": "2026-11-15",
  "rangeDays": 30,
  "checkInMinutes": 5,
  "goalMinutes": 40,
  "summary": {
    "currentStreak": 5,
    "longestStreak": { "days": 14, "endDate": "2026-10-25" },
    "week": { "from": "2026-11-10", "to": "2026-11-15", "minutes": 272, "checkedDays": 6 },
    "month": { "from": "2026-11-01", "to": "2026-11-15", "minutes": 632, "checkedDays": 14 },
    "year": { "from": "2026-01-01", "to": "2026-11-15", "minutes": 12300, "checkedDays": 253 },
    "last30": { "from": "2026-10-17", "to": "2026-11-15", "minutes": 1056, "checkedDays": 26 },
    "averageMinutes30": 35.2
  },
  "trend": [{ "date": "2026-10-17", "minutes": 36, "checkedIn": true }],
  "heatmap": [{ "date": "2025-11-16", "minutes": 0, "checkedIn": false, "level": 0 }],
  "heatLevels": [5, 30, 60, 120],
  "runs": {
    "total": 27,
    "byStatus": { "success": 23, "failed": 4, "stopped": 0, "interrupted": 0 },
    "byTrigger": { "manual": 6, "schedule": 10, "split": 0, "retry": 6, "catchup": 5, "resume": 0 },
    "rescued": 5,
    "catchups": 5,
    "loginPrompted": 1
  },
  "challenge": null,
  "note": "按本工具运行记录统计，非微信读书官方数据"
}
```

| 字段 | 说明 |
| --- | --- |
| `trend` | 最近 `rangeDays` 天（含今天）每天的分钟数 |
| `heatmap` | 最近 365 天；`level` 0 为没有阅读或不满 `heatLevels[0]` 分钟，1–4 依次为满 5、30、60、120 分钟 |
| `runs` | 最近 `rangeDays` 天排队、已经结束的运行：各结果与触发方式的次数；`rescued` 为成功的重试与恢复，`catchups` 为每日目标的补跑，`loginPrompted` 为出现过扫码登录的次数（0.4.0 起记录） |

图表用 Vue 模板直接画 SVG，位置与尺寸写在 SVG 属性上，颜色用 `panel.css` 中的类（浅色、深色主题各一组），不引入图表库，也不使用内联样式。每个柱子与格子带 `<title>`，悬停与读屏软件都能读到日期与分钟数。

### 数据保留

| 数据 | 保留 | 说明 |
| --- | --- | --- |
| 阅读截图 | 每个账号最近 `screenshotRetentionRuns` 次有截图的运行（默认 3，0 为不保留） | 仅登录等没有截图的运行不占名额 |
| 运行日志 | `logRetentionDays` 天（默认 30），按运行结束时间计算 | 删除后日志接口返回 404，运行历史中 `hasLog` 为 false |
| 运行记录 | 永久 | 打卡日历依赖它 |

清理在面板启动时、每次运行结束后、修改这两项设置后以及每 6 小时执行一次；进行中的运行不清理。已删除账号留下的运行记录同样按此清理。同时删除账号数据目录中一天以前的残留文件：发送邮件时没删掉的 `email-*.png` 与写入中断留下的 `*.tmp`。

内置浏览器的资料目录 `accounts/<id>/profile/` 在每次运行开始前整理：超过 300 MB 时清空其中的缓存（HTTP 缓存本身限制为 50 MB）。在账号“配置”页可以查看占用并重置，见 `docs/reader.md` 的“浏览器资料目录”。

### 笔记同步

在账号的“配置”中填写微信读书 API Key（在微信读书 App 中申请）后，面板每天到全局设置“每天同步笔记的时间”（`notesSyncAt`，默认 04:30，面板时区）为启用的账号同步一次，也可以随时手动同步。只读取本人的划线与想法（含书评），口径与官方 Skill 的笔记导出一致；书签只有数量。

```
accounts/<id>/notes/
  index.json             # 有笔记的书、各书的数量、最近一次同步的时间与错误
  books/<bookId>.json    # 一本书的章节、划线与想法（官方回包整理后的字段）
  markdown/<书名>.md      # 同一内容的 Markdown：按章节，划线为引用，想法紧随其后；书名重复时加上 bookId
```

- 增量：笔记本概览中最近笔记时间（`sort`）、划线数与想法数都没变的书不重新读取；逐本读取，间隔 300 毫秒。
- 在微信读书中删光了笔记的书不删除文件，在 `index.json` 中标记 `removed`，作为备份保留。
- 失败时（API Key 失效、网络或接口出错）保留上一次的结果，在 `index.json` 中记下原因与时间；每日自动同步失败时按账号的通知配置发送失败通知，当天不再自动重试。
- 在“书库”中浏览、搜索与下载，见“页面”。
- 文件只在面板数据目录中，备份配置（“备份与迁移”）不包含笔记；需要时直接备份 `accounts/<id>/notes/`。

### 每周阅读报告

账号配置“微信读书 API”分组中的“每周阅读报告”（`notifyOnWeeklyReport`，默认开，可以放在全局默认里）在填写了 API Key 时生效：每周一到全局设置“每周一发送阅读报告的时间”（`weeklyReportAt`，默认 09:00，面板时区）之后，经账号的通知渠道推送一次 `weeklyReport`，内容为：

```
11-10 至 11-16 阅读 5 小时 12 分钟，读了 6 天，日均 44 分钟
比前一周多 1 小时 3 分钟（+25%）
读得最多：《置身事内》2 小时 10 分钟；《人类简史》1 小时 5 分钟
新增划线 12 条、想法 3 条（2 本书）
数据来自微信读书 API，包含在手机上的阅读。
```

- 周按面板时区的周一到周日；读取官方统计时取那一周周四正午作为 `baseTime`，避开时区差异；统计新增划线与想法的窗口从北京时间的周一零点起算 7 天，不使用回包中的 `baseTime`。时长、天数与日均来自官方回包（`totalReadTime`、`readDays`、`dayAverageReadTime`，单位秒），包括在手机上的阅读，与面板自己的运行统计不是同一口径。
- 新增划线与想法按已同步笔记中的创建时间统计（已删光笔记的书不计入），没有同步过笔记时不写这一行。笔记每天 04:30 同步，早于默认的报告时间。
- 发过的周记在 `reports.json`，重启后不重复；周一没发出去（面板停机、接口出错、所有通知渠道都发送失败）时，本周之后的日子每天到 `weeklyReportAt` 再试一次。账号停用时不发送。
- 账号“配置”页可以预览上周的报告，或立即发送到本账号的通知渠道（不看开关）；立即发送成功后同样记为已发送，到点不再重复推送。

### 备份与迁移

在“设置 › 备份与迁移”中导出与导入，或用 `node src/cli.js export --out <文件>` 导出（见 `docs/cli.md`）。用于迁移到另一台机器，或把配置放进定期备份。实现见 `src/panel/backup.js`。

| 内容 | 是否包含 |
| --- | --- |
| 面板设置、全局默认配置、账号及其覆盖配置、调度规则、挑战、每日目标 | 始终包含 |
| 密钥类配置（Bark Key、ntfy 主题、令牌与密码、SMTP 密码、Webhook 地址与请求头、Telegram 令牌）与带密码的地址（Selenium、Bark 与 ntfy 服务器、Telegram 接口地址等地址类配置中写了 `用户名:密码@` 的） | 可选，默认不包含；不包含时在 `omittedSecrets` 中列出，导入后需要重新填写 |
| 各账号的登录 cookies | 可选，默认不包含；导入到已有账号且该账号保留了浏览器资料时，下次运行仍优先用资料目录中的登录状态，cookies.json 只在资料目录未登录或被重置后使用 |
| 面板密码、passkey、会话 | 不包含（passkey 与域名绑定，换机器后本来就要重新添加） |
| 运行记录、日志、截图、浏览器资料 | 不包含，需要时直接备份 `data/` 目录 |

备份文件结构：`{ format: "weread-assistant-backup", formatVersion: 1, appVersion, exportedAt, secretsIncluded, cookiesIncluded, omittedSecrets, settings, defaults, accounts, sealed }`。包含密钥或登录状态时必须设置备份密码（至少 8 位），这两部分只放在 `sealed` 中：用备份密码经 scrypt（N=32768、r=8、p=1，随机盐）派生密钥后以 AES-256-GCM 加密（随机 IV，带认证标签，认证数据绑定格式名与文件自己的 `formatVersion`），文件中的其他部分不含任何密钥值。是否包含密钥以加密部分里的 `secretsIncluded` 为准，外层的同名字段只用于显示。读取时 scrypt 参数的内存与计算量不能超过默认参数的 2 倍。最多 200 个账号，超过时不导出。

| 导入规则 | 说明 |
| --- | --- |
| 先预览再应用 | 预览返回将要新增、覆盖、跳过与移除的账号，设置与全局默认配置的变化（密钥显示为掩码），无效条目与原因，以及需要重新填写的密钥；预览不写入任何内容 |
| 账号 | `options.accounts` 为 `merge`（默认，保留现有账号）或 `replace`（备份中没有的账号从面板移除，保留数据目录）；合并时同 ID 账号默认跳过，`options.overwrite` 为 true 时覆盖 |
| 设置 | `options.settings`（默认 true）时同时导入面板设置与全局默认配置（以备份为准整体替换全局默认） |
| 校验 | 全部内容都走面板接口的校验：账号 ID、名称、配置项（逐项，无效的项跳过）、调度规则、挑战、每日目标与分段阅读；账号 ID 用作目录名，无效时整条跳过。无效条目不影响其他内容 |
| 密钥 | 密钥只接受来自加密部分的：未加密的部分出现密钥（文件被改动过，例如把推送地址换成别人的）时整个文件无效，不导入任何内容。备份不含密钥（或外层写着包含、却没有能解开的加密部分）时，同 ID 账号与全局默认中已有的密钥保留 |
| 正在运行的账号 | 不覆盖、不移除，预览中标出 |
| 一次写入 | 全部变化在一次写入中完成；写入前把 `panel.json` 另存为 `panel.json.pre-import-<时间>`（0600，保留最近 3 份），导入错了可以拿回来；cookies 在写入后写到各账号的 `cookies.json`（0600） |
| 版本 | `formatVersion` 比当前面板支持的新时拒绝并提示升级面板 |
| 鉴权 | 导出与导入都要求 5 分钟内登录或二次验证过，并校验 `X-WA-Request`；导入的请求体在鉴权之后才按 2MB 上限解析 |

### 调度

每个账号可以有多条调度规则，到点后以“定时”方式把阅读加入运行队列。时间按面板设置中的时区（默认 `Asia/Shanghai`）解释，夏令时由时区数据处理。

| 类型 | 字段 | 示例 | 换算的 cron 表达式 |
| --- | --- | --- | --- |
| 每天固定时间 | `times`：1–24 个 `HH:MM`，去重并排序 | `{ "type": "daily", "times": ["06:00", "18:30"] }` | `0 6 * * *`、`30 18 * * *` |
| 每 N 小时 | `hours`：1、2、3、4、6、8、12（24 的约数）；`minute`：0–59，默认 0 | `{ "type": "interval", "hours": 6, "minute": 30 }` | `30 */6 * * *`（00:30、06:30、12:30、18:30） |
| cron | `expression`：5 段（分 时 日 月 周），不接受秒字段与 `@daily` 等别名，必须会触发 | `{ "type": "cron", "expression": "30 6 * * 1-5" }` | 原样使用 |

每条规则还有 `id`（小写字母与数字，1–16 位；不提交或重复时自动生成 6 位 ID）、`enabled`（默认 true）与 `jitterMinutes`（随机延后，0–30 分钟，为 0 时不保存）。每个账号最多 10 条规则。

| 规则 | 说明 |
| --- | --- |
| 生效时机 | 时区、账号启用状态或调度规则变化后整体重建定时任务（其他修改不重建）：修改规则、启用或停用账号、修改时区、删除账号都立即生效 |
| 停用 | 停用的规则、停用账号的所有规则都不触发，接口中也没有触发时间 |
| 重复触发 | 账号已在运行或排队时跳过本次触发，在 `panel.log` 中记录 `定时触发跳过：账号 <id>，规则 <规则 ID>（<说明>）：账号已在运行或排队：<id>` |
| 运行记录 | 定时触发的运行 `trigger` 为 `schedule`，`scheduleId` 为规则 ID；运行日志第一行为 `加入队列：定时触发（规则 <规则 ID>），阅读` |
| 随机延后 | 规则带 `jitterMinutes` 时，到点后随机延后 0 到该值分钟再加入队列，只往后不提前；等待中的项目写入 `planner.json`，重启不丢。页面上的下次运行显示为“06:00 到 06:10 之间” |
| 错过的时间 | 面板停机期间错过的时间，重启后在补触发宽限时间内的，每条规则补触发一次（见下文） |
| 手工修改 | 手工写入 `panel.json` 的无效规则在启动时跳过并记录日志，不影响其他规则；接口中照常返回，说明为“无效规则（<类型>）”，没有触发时间 |

### 重试、补跑与恢复

计划器（`src/panel/planner.js`）负责调度器到点触发之外的自动运行。自动触发指定时（`schedule`）、分段阅读（`split`）、补跑（`catchup`）、恢复（`resume`）与重试（`retry`）；手动启动的运行不重试、不恢复。

| 项目 | 规则 |
| --- | --- |
| 失败重试 | 自动触发的运行因阅读流程报错（`error`）、超时被结束（`timeout`）或子进程异常退出（`crash`）而失败时重试，间隔依次为 5、15、30 分钟，之后每次 30 分钟；次数取面板设置 `retryCount`（0–5，默认 2，0 为关闭）。扫码超时、配置无效、手动停止、账号被停用或删除都不重试。重试只读剩余的分钟（这次计划的时长减去已读的分钟；没开始阅读时按配置的时长；已经读满时不重试），运行记录的 `attempt` 加 1，`originRunId` 指向最初那次运行。重试或随机延后的定时运行到期时账号正在运行或排队（例如手动运行），每 5 分钟再试一次，从原定时间起顺延超过 2 小时才放弃，并记录日志；定时运行记录的 `delayedMinutes` 包括顺延的时间 |
| 失败通知 | 面板随启动消息下发 `retry: { attempt, retriesLeft }`。还会重试时子进程不发失败通知；最后一次失败的通知写明“已重试 N 次”。不再重试时由面板按账号的通知配置代发失败通知的情况：子进程崩溃或超时被结束，来不及发；子进程启动时还有重试次数、出错时没有发通知，但结束时没有安排重试（运行中调小了重试次数、停用了账号、面板正在停止，或已经读满） |
| 每日目标 | 账号的 `goal: { enabled, minutes, checkAt }`。每天到 `checkAt`（面板时区）之后，当天累计分钟数（与“设置 › 自动阅读”同一口径）低于目标时补跑差额：补跑时长不超过到当天 23:57 剩余的分钟数，每个账号每天最多 3 次（加入队列成功才计数）；账号正在运行或还有待办时等它们结束后再检查，之后该账号每有一次运行结束都会再检查。手动停止了自动运行后，当天不再补跑；自动运行需要扫码而超时后，重新登录之前不补跑（见下一行），扫码超时的补跑通知写明“今天还差 N 分钟，在面板中扫码登录（「仅登录」即可）后会自动补读”。目标由用户填写，不随挑战变化；设置了挑战时页面给出建议值（月卡每天 60 分钟，年卡约 50 分钟） |
| 扫码后补读 | 自动运行因扫码超时失败后，计划器记下这次运行（同一天再次超时以最近的一次为准），当天的每日目标补跑先停下。之后同一天里这个账号任何一次运行成功（说明已经重新登录）就解除：成功的是「仅登录」时接着补读，已过每日目标检查时间的按目标补差额（计入每天 3 次），否则以 `retry` 补读失败那次剩下的分钟（`attempt` 加 1、`originRunId` 指向最初那次运行；没开始阅读时按配置的时长）；成功的是阅读时不另外补读，结束后照常检查每日目标。面板刚启动、启动恢复还没完成时登录成功的，补读记成立即到期的待办，恢复完成后执行。第二天不再等待。自动触发的阅读扫码超时的通知写明“在面板中扫码登录（「仅登录」即可）后会自动补读”；页面上每日目标卡片显示“等扫码登录后补读”，“设置 › 自动阅读”的账号卡片也给出提示 |
| 分段阅读 | 账号的 `split`（可选，与调度规则同时使用时两者叠加）。计划器每天第一次检查时为每个开启的账号排好当天的各段：在 `from`–`to` 之间读 `minutes` 减去今天已读的分钟数，段数在“按每段最长需要的段数”与“按每段最短最多的段数”之间随机，每段长度在 `minSegment`–`maxSegment` 之间随机；分不成每段都在这个范围内时（例如每段固定 20 分钟、一天 50 分钟），前面各段读满 `maxSegment`，只有最后一段读剩下的、短于 `minSegment`，相邻两段至少间隔 30 分钟，开始时间随机；时段不够时（例如当天中途开启）少读一些。计划写入 `planner.json` 的 `splits`。到点时：今天已读满 `minutes` 就取消剩下的段；账号正在运行、排队或还有待办时等到下一次检查，晚了 2 小时仍没开始就跳过；否则以 `split` 加入队列，读这一段的分钟数（不超过今天还差的），记录 `delayedMinutes`。失败时与定时运行一样重试，面板停止时被中断的也会恢复；与定时运行一样，手动停止某一段只停这一段（当天不再做每日目标补跑），后面的段照常运行。`planner.json` 中日期、时间或分钟数无效的计划与段加载时丢弃。修改设置后立即重新排今天剩下的段，已经开始的段不受影响；关闭或删除账号后删除计划；还有没开始的段时不发晚间断签预警 |
| 晚间断签预警 | 账号配置 `notifyOnCheckinWarning`（默认开）与 `checkinWarningAt`（`HH:MM`，面板时区，默认 `21:30`，可以按账号覆盖）。到这个时间后，今天的分钟数（与“设置 › 自动阅读”同一口径）不到 5 分钟，账号没有正在运行或排队、没有待办，启用的调度规则今天也不再触发、每日目标的检查时间已过（或今天不能再补跑、已读够目标）时，经账号的通知渠道发送一次 `checkinWarning`，正文写明今天读了多少分钟，以及是在等扫码还是手动停止过；配置了 `PANEL_PUBLIC_URL` 时附账号实时页面的链接。每个账号每天最多一次，发过的日期记在 `planner.json` 的 `checkinWarned` 中，重启后不重复；账号停用时不提醒。只提醒“每天应该打卡”的账号：有启用的调度规则、启用的每日目标或开启的分段阅读，只手动运行的账号不提醒 |
| 启动恢复 | 面板启动 2 分钟后处理停机期间的遗留，只处理补触发宽限时间（面板设置 `catchupGraceMinutes`，0–720 分钟，默认 120；0 为不恢复也不补触发）以内的：① 被中断的自动运行（面板停止时由运行队列标记，或崩溃后启动时标记）以 `resume` 补读剩余分钟（排队时被中断的按配置的时长，已经读满的不恢复），每次被中断的运行只恢复一次，恢复出来的运行再被中断时不再恢复；② 停机期间错过的调度，在上次检查时间与宽限时间的起点之间找出每条规则最近错过的一次，补触发一次（启动恢复完成之前调度器照常触发，但不更新检查时间，这时再次崩溃也不会漏掉）（`delayedMinutes` 为晚了多少分钟），超过宽限时间的只记录日志；③ 停机期间到期的重试与随机延后的定时运行，超过宽限时间的丢弃；④ 停机跨过了每日目标的检查时间时补做一次检查 |
| 时长随机增加 | 运行配置 `durationJitter`（0–30 分钟，默认 0）：普通运行的实际时长为设定时长加 0 到该值之间的随机分钟数，只增不减；重试、补跑与恢复按计划器给出的分钟数读，不再增加 |
| 状态文件 | `planner.json`（0600，原子写入）：最近一次检查的时间 `lastCheckAt`、待办 `pending`（重试、随机延后的定时运行、待恢复的运行）、每个账号当天的补跑次数 `catchups`、最近一次发断签预警的日期 `checkinWarned` 与当天的分段计划 `splits`。文件丢失或损坏时当作没有待办，到期时间无效的待办丢弃，不影响启动 |
| 面板停止 | 不再安排新的重试与补跑；已有待办留在文件里，下次启动时按上面的规则处理 |

### 实时推送

`GET api/events` 为 SSE（`text/event-stream`），前端用 `EventSource` 连接：

| 事件 | 数据 | 说明 |
| --- | --- | --- |
| `snapshot` | `{ runs }` | 连接后立即发送一次，内容同 `GET api/runs`；断线重连后以它为准 |
| `run` | 运行状态 | 任一运行的状态或进度变化 |
| `log` | `{ runId, accountId, line }` | 运行日志新增一行 |
| `ping` | `{}` | 心跳，每 15 秒一次；页面 45 秒内没有收到任何事件时认为连接已经断开（代理静默丢包、休眠唤醒后的半开连接），显示断线提示并重新连接 |

响应头带 `Cache-Control: no-cache` 与 `X-Accel-Buffering: no`，`retry: 3000` 让浏览器断线 3 秒后重连。退出登录、修改密码时立即断开相应会话的连接（修改密码会断开所有旧会话的连接）。每 15 秒发送一次心跳事件 `ping`，同时检查会话是否过期，过期的连接在下一次心跳时断开。长连接不会延长会话有效期。

### Selenium 状态与 noVNC

`GET api/selenium/status` 对全局默认配置与各账号实际生效配置中的每个 Selenium 地址查询一次 `/status`（同一地址同时只发一个请求）；地址为空的配置使用内置浏览器，合为一项（`builtin` 为 true、`url` 为空），由 `chromium-browser --version` 与 `chromedriver --version` 判断是否可用（两者主版本不一致时同样为 `unreachable`；同时只检查一次，多个页面同时刷新时共用结果；面板启动时在后台检查一次，结果随运行配置下发给阅读子进程），`message` 为浏览器版本（如 `Chromium 155.0.8059.84 Alpine Linux`），`sessions` 为 null：

```json
{
  "checkedAt": "2026-10-16T10:00:00.000Z",
  "maxConcurrentRuns": 1,
  "servers": [
    {
      "url": "http://selenium:4444",
      "builtin": false,
      "isDefault": true,
      "accounts": [{ "id": "me", "name": "我" }],
      "panelRuns": 1,
      "state": "busy",
      "ready": false,
      "message": "Selenium Grid not ready.",
      "sessions": { "used": 1, "total": 1 },
      "nodes": 1,
      "error": ""
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `url` | Selenium 地址，没有协议时按 `http://` 处理；去掉了其中的用户名与密码（查询时仍会带上） |
| `isDefault` / `accounts` | 是否为全局默认配置中的地址；实际使用该地址的账号（配置无效的账号不列出） |
| `panelRuns` | 面板在该地址上已启动的运行数，每个运行占用一个会话 |
| `state` | `ready` 就绪；`busy` 会话已满（Grid 在会话全部占用时 `ready` 为 false，不算故障）；`not-ready` 未就绪（刚启动、没有可用节点等）；`unreachable` 无法连接 |
| `sessions` | `{ used, total }`：Selenium Grid（含 `selenium/standalone-*` 镜像）由节点的会话槽位得到，`total` 只计状态为 UP 的节点、每个节点不超过其 `maxSessions`；chromedriver 不提供会话数，为 null |
| `error` | 无法连接时的原因：连接被拒绝、找不到主机、3 秒内没有响应、返回的不是 Selenium 状态、HTTP 状态码等 |

| 页面行为 | 说明 |
| --- | --- |
| 刷新 | 打开“设置 › 自动阅读”时查询，之后每 30 秒（页面在后台时跳过）、运行开始或结束 3 秒后各刷新一次，也可点“刷新” |
| 无法连接 | 卡片变红并提示“阅读和扫码登录都无法开始”，给出处理办法：内置浏览器不可用时说明镜像中已包含浏览器，不用镜像时安装 Chromium 与 chromedriver 或填写 Selenium 地址；Selenium 连不上时确认它在运行、检查地址，改用内置浏览器时把地址清空 |
| 不属于面板的会话 | 已用会话数多于面板自己的运行时提示：可能是其他程序在用，或没有正常关闭的会话（Selenium 会在会话空闲超时后回收） |
| 并发数超过会话数 | 设置中的“同时运行的账号数”（不超过使用该地址的账号数）大于该 Selenium 的会话数时提示：多出的运行会在 Selenium 中等待，超时后失败；应调低设置或调大 `SE_NODE_MAX_SESSIONS` |
| 多个地址 | 每个地址一行，标出是否为全局默认与使用它的账号；整体状态取最差的一个 |

阅读子进程连接浏览器前也会查询一次，在运行日志中记录 `Selenium 状态（<地址>）：就绪，已用 0/1 个会话：Selenium Grid ready.`；连不上时运行失败，错误为 `无法连接 Selenium（<地址>）：连接被拒绝（ECONNREFUSED），请确认 Selenium 正在运行、地址正确`。日志中的地址同样去掉用户名与密码。

阅读子进程使用内置浏览器时，在运行日志中记录 `内置浏览器：<浏览器版本>`。

noVNC 默认关闭，只在使用 Selenium 时可用（内置浏览器以无界面模式运行，没有画面，可以看运行中的截图）：只有在设置中填写“noVNC 地址”后，“设置 › 自动阅读”与进行中运行的实时页面才显示“查看浏览器画面（noVNC）”链接（新窗口打开，`rel="noopener noreferrer"`）。`selenium/standalone-*` 镜像在容器内 7900 端口提供 noVNC。地址后可加 noVNC 参数，如 `http://192.168.1.10:7900/?autoconnect=1&resize=scale&view_only=1`。这个地址是给浏览器打开的链接，接口原样返回、不做掩码：不要在其中写入 VNC 密码（如 `?password=`）或用户名密码，打开后在 noVNC 页面中输入密码。

| 安全 | 说明 |
| --- | --- |
| 画面即已登录的浏览器 | 能打开 noVNC 并知道 VNC 密码的人可以看到并操作已登录微信读书的浏览器 |
| 不经反向代理暴露 | 不建议经反向代理或公网暴露 7900 端口；只映射到本机（`127.0.0.1:7900:7900`）或可信局域网的地址 |
| 修改默认密码 | Selenium 镜像默认 VNC 密码为 `secret`，开启前用 `SE_VNC_PASSWORD` 修改 |
| 只读 | `SE_VNC_VIEW_ONLY=1` 让 VNC 只能看、不能操作；同一 Selenium 同时运行多个会话时，画面中多个浏览器窗口重叠显示 |
| 地址中的密码 | noVNC 支持在地址中带 `password=` 参数，但设置中的地址会显示在页面上，不建议写入 |

### 数据与配置

```
data/
  panel.json              # 面板设置、全局默认配置、账号与调度规则、密码哈希与 passkey 公钥（0600）
  panel.json.bak          # 上一版 panel.json，损坏时自动恢复（0600）
  panel.log               # 面板日志；启动时上一次的日志改名为 panel.log.1
  panel.lock              # 面板运行期间存在，防止同一数据目录启动多个面板
  sessions.json           # 已登录的会话（只有令牌哈希，0600），见“安全”；备份时建议排除
  panel.json.pre-import-* # 导入配置备份前的 panel.json（0600，保留最近 3 份），见“备份与迁移”
  accounts/<id>/          # 账号数据（0700）：cookies.json、login.png、login-qr.png（0600；命令行运行时的截图也在这里）
  accounts/<id>/profile/  # 内置浏览器的资料目录（0700）：缓存、本地存储与登录状态，备份时可以排除；profile.broken/ 为最近一次重置前的目录
  accounts/<id>/notes/    # 同步的笔记（0700，文件 0600），见“笔记同步”
  reports.json            # 每周阅读报告：各账号已发送的周（0600）
  planner.json            # 计划器的待办与当天的补跑次数（0600），见“重试、补跑与恢复”
  runs/<id>/<runId>/      # 每次运行（目录 0700，启动时收紧旧目录）：meta.json、output.log、screenshot-*.png、error.png（0600）
```

`panel.json` 的结构：

```json
{
  "version": 1,
  "auth": {
    "passwordHash": "scrypt$...",
    "passwordLogin": true,
    "webauthnUserId": "<首次添加 passkey 时生成>",
    "passkeys": [
      {
        "id": "<凭据 ID>",
        "publicKey": "<公钥（COSE，base64url）>",
        "counter": 0,
        "transports": ["internal", "hybrid"],
        "backedUp": true,
        "rpId": "example.com",
        "name": "我的 iPhone",
        "createdAt": "2026-10-30T00:00:00.000Z",
        "lastUsedAt": null
      }
    ]
  },
  "settings": {
    "timezone": "Asia/Shanghai",
    "maxConcurrentRuns": 1,
    "logRetentionDays": 30,
    "screenshotRetentionRuns": 3,
    "notesSyncAt": "04:30",
    "weeklyReportAt": "09:00",
    "vncUrl": ""
  },
  "defaults": { "duration": 68 },
  "accounts": [
    {
      "id": "me",
      "name": "小明",
      "enabled": true,
      "createdAt": "2026-10-15T00:00:00.000Z",
      "overrides": { "selection": -1 },
      "schedules": [{ "id": "a1b2c3", "type": "daily", "times": ["06:00"], "enabled": true }],
      "challenge": { "type": "month", "startDate": "2026-10-01" },
      "goal": { "enabled": true, "minutes": 60, "checkAt": "22:00" },
      "split": { "enabled": true, "minutes": 60, "from": "07:00", "to": "23:00", "minSegment": 15, "maxSegment": 35 }
    }
  ]
}
```

| 规则 | 说明 |
| --- | --- |
| 配置合并 | 账号覆盖 > 全局默认 > 内置默认 |
| 面板管理的配置项 | 数据目录为 `accounts/<id>`、通知中的账号名称为账号名称，不能通过接口修改。0.4.0 删除了不起作用的 `profileName`，升级后第一次启动时从全局默认与账号覆盖中清除（只做一次，记录在 `migrations` 中） |
| 修改语义 | 提交的项按配置清单校验并转换类型；`null` 或空字符串表示删除该项，回到上一级的值 |
| 密钥只写不读 | 接口返回 `••••••`；提交掩码或空字符串表示不修改，提交 `null` 表示清除 |
| 账号 ID | 小写字母、数字与短横线，1–32 位，不以短横线开头或结尾；创建后不可修改 |
| 删除账号 | 默认保留数据目录与运行记录，重新添加同 ID 的账号时沿用其中的 cookies |
| 停用账号 | `enabled: false` 的账号不会被定时运行，也不能手动运行（接口返回 409，`run --account` 直接报错）；已在排队的运行开始前发现账号被停用时记为已停止 |
| 按账号运行 | `node src/cli.js run --account <id>` 按上述合并结果运行一次，见 `docs/cli.md` |

### passkey

面板保存着各账号的微信读书 cookie，除密码外还可以用 passkey（手机或电脑的指纹、面容、PIN，或 iCloud 钥匙串、Google 密码管理器、1Password 等同步的通行密钥）登录。passkey 不能被钓鱼网站骗走，服务端只保存公钥。默认两种方式都可以用；添加 passkey 后也可以关闭密码登录，见下文“关闭密码登录”。

使用条件：

| 条件 | 说明 |
| --- | --- |
| `PANEL_PUBLIC_URL` | 必须设置为面板的 HTTPS 地址（本机调试时可以是 `http://localhost:<端口>/`）。passkey 绑定这个地址的域名（RP ID）与 origin，二者只取自该变量，不按请求的 Host 推断；域名末尾的点会去掉（`https://example.com./` 按 `https://example.com` 提供）。没有设置、不是 HTTPS 或是 IP 地址时不提供 passkey，设置页说明原因，已添加的仍可查看与删除 |
| 打开面板的地址 | 只能在 `PANEL_PUBLIC_URL` 的地址上用 passkey，用内网 IP 或其他域名打开时只能用密码登录（登录页给出提示） |
| 子路径 | 部署在子路径下（`PANEL_BASE_PATH`）不影响 passkey，域名相同即可 |
| 反向代理 | 建议设置 `PANEL_TRUST_PROXY`，按真实客户端 IP 限速（经 https 的 `PANEL_PUBLIC_URL` 访问时会话 cookie 总会带 `Secure`） |
| 更换域名 | 已添加的 passkey 只在添加时的域名下可用：更换域名后它们在设置页标为“当前域名不可用”，启动日志给出提示，需要用密码登录后重新添加，并删除旧的 |

使用方法：在“设置 › 登录与安全”中填写名称（例如“我的 iPhone”）后点“添加 passkey”，按浏览器提示验证；之后登录页出现“使用 passkey 登录”。最多添加 20 个。

| 规则 | 说明 |
| --- | --- |
| 二次验证 | 添加、改名、删除 passkey 与切换密码登录要求当前会话在 5 分钟内登录或二次验证过，否则先用 passkey 或密码再验证一次 |
| 验证要求 | 要求可发现凭据（登录时不用输入用户名）与用户验证（指纹、面容或 PIN）；不要求证明设备型号（attestation 为 none）；算法为 EdDSA、ES256、RS256 |
| challenge | 5 分钟内有效、只能使用一次，只能用于申请时的用途；二次验证与添加还绑定申请时的会话。二次验证与添加用的保存在内存中，同时有效的最多 100 个，超出时丢弃最早的（只有已登录的会话能申请）。登录用的未登录也能申请，不在服务端保存：challenge 中带过期时间与 HMAC（密钥每次启动随机生成），只接受规范的 base64url 写法，校验期间占住（同一个 challenge 并发提交时只有一个进入校验），校验成功才记为用过、防止重放（签名不对的请求不留下记录，再多也挤不掉用过的记录），未登录的请求申请再多也挤不掉别人正在使用的 challenge。面板重启后需重新发起 |
| 签名计数 | 每次登录记录认证器返回的签名计数，计数不增反减时拒绝（同步的 passkey 计数始终为 0，不受影响） |
| 删除 | 删除 passkey 后，用它登录的其他会话立即失效；修改面板密码时所有会话失效，与登录方式无关 |
| 限速 | passkey 登录与二次验证的失败同样计入按 IP 的登录限速（登录时不是当前域名下已添加的 passkey 不计入：passkey 的 ID 不公开，这类请求不可能成功，计入只会让伪造 `X-Forwarded-For` 的人锁住别人的 IP）；它们不计入全局上限，也不受全局暂停影响（见“安全”中的登录限速） |
| 备份 | `panel.json` 中只有公钥，泄露后不能用来登录；但其中的 passkey ID 可以用来发起会计入限速的失败登录，`X-Forwarded-For` 可被伪造时能借此锁住任意 IP（最长 15 分钟，重启面板解除），备份仍应妥善保管；从备份恢复 `panel.json` 时 passkey 与“允许密码登录”的设置一并恢复 |

#### 关闭密码登录

添加 passkey 后，可以在“设置 › 登录与安全”中关闭“允许用面板密码登录”，之后只能用 passkey 登录。关闭前页面会说明后果，并要求用 passkey 验证一次，确认它在当前域名下能用。密码哈希仍然保留，重新打开后沿用原来的密码。

| 规则 | 说明 |
| --- | --- |
| 关闭的条件 | 当前域名下至少有一个可用的 passkey，并且 5 分钟内用 passkey 登录或验证过（用密码验证不算） |
| 关闭之后 | 密码登录返回 403，不校验密码；二次验证只能用 passkey；不能修改密码；其他用密码登录的会话立即退出（含实时推送），当前会话保留 |
| 最后一个 passkey | 不能删除当前域名下最后一个可用的 passkey，需要先打开密码登录 |
| 打开 | 5 分钟内验证过即可（密码登录关闭期间只能用 passkey 验证） |
| 实际是否允许 | 设置中打开，或设置了 `PANEL_FORCE_PASSWORD_LOGIN=true`，或当前域名下没有可用的 passkey（换了域名、去掉了 `PANEL_PUBLIC_URL` 或改成 HTTP）时，都允许密码登录；后两种情况启动日志与设置页说明原因，不修改设置 |
| 用内网 IP 打开 | passkey 只能在 `PANEL_PUBLIC_URL` 的地址上用，关闭密码登录后用内网 IP 打开面板将无法登录 |
| 降级 | 退回不支持该开关的旧版本时，旧版本不认这个设置，密码登录重新可用 |

登录不了时的恢复办法：

| 情况 | 办法 |
| --- | --- |
| 丢了唯一的设备，passkey 没有同步 | 在 `docker-compose.yml` 的 `app` 中加上 `PANEL_FORCE_PASSWORD_LOGIN=true`，执行 `docker compose up -d`；用密码登录，添加新的 passkey、删除丢失的；然后删掉这个变量再执行一次 `docker compose up -d` |
| 同时忘了密码 | 同上，再加上 `PANEL_PASSWORD=新密码`（至少 8 位） |
| passkey 已同步到 iCloud 钥匙串、Google 密码管理器等 | 在新设备上登录同一个账号即可，不受影响。这类 passkey 的安全性取决于这些账号，建议为它们开启两步验证 |
| 换了域名 | 旧的 passkey 全部不可用，密码登录自动恢复；用密码登录后在新域名下重新添加，再关闭密码登录 |

### API 令牌与 api/v1

给脚本、快捷指令、Home Assistant 与 AI 助手用的长期凭据，在“设置 › 登录与安全 › API 令牌”中新建：

| 权限（scope） | 可以做的事 |
| --- | --- |
| `read` | 查看账号状态（今天的分钟数与是否打卡、连续打卡天数、正在进行与最近一次运行、下次运行时间、每日目标与挑战进度、计划器的待办）与运行记录 |
| `run` | 开始阅读或仅登录、停止运行 |
| `notes` | 读取笔记的同步状态、书单、一本书的笔记与 Markdown、搜索，立即同步笔记，生成上周的阅读报告 |

令牌还可以限定账号（不能访问的账号与不存在的一样返回 404）与有效期。令牌不能修改设置、配置与调度，看不到配置、密钥、cookies、登录链接与截图。

请求时带上 `Authorization: Bearer wat_…`，返回 JSON（Markdown 接口为 `text/markdown`），错误为 `{ error, message }`：401 令牌无效或过期，403 没有权限，404 账号不存在或不能访问，429 认证失败过多。

| 方法与路径（相对子路径） | 权限 | 说明 |
| --- | --- | --- |
| `GET api/v1/me` | 任意 | 令牌的名称、权限与能访问的账号 |
| `GET api/v1/accounts` | `read` | 能访问的账号的状态 |
| `GET api/v1/accounts/:id` | `read` | 一个账号的状态，另含 `goal`、`challenge`（挑战进度）与 `planned`（待办、今天的分段） |
| `GET api/v1/accounts/:id/runs` | `read` | 最近的运行，`?limit=`（1–50，默认 10） |
| `POST api/v1/accounts/:id/runs` | `run` | `{ mode?: "read" \| "login" }` 立即运行，202；已在运行或排队时 409 |
| `POST api/v1/accounts/:id/stop` | `run` | 停止当前的运行，202 |
| `GET api/v1/accounts/:id/notes` | `notes` | 笔记同步状态与书单 |
| `POST api/v1/accounts/:id/notes/sync` | `notes` | 立即同步笔记，202；没有配置 API Key 时 400 |
| `GET api/v1/accounts/:id/notes/search` | `notes` | `?q=` 搜索划线与想法 |
| `GET api/v1/accounts/:id/notes/books/:bookId` | `notes` | 一本书按章节整理的划线与想法 |
| `GET api/v1/accounts/:id/notes/markdown`、`…/notes/books/:bookId/markdown` | `notes` | 全部书或一本书的 Markdown |
| `GET api/v1/accounts/:id/reports/weekly` | `notes` | 上周的阅读报告 `{ weekStart, weekEnd, text }` |

例如在 iOS 快捷指令或 cron 中立即读一次：

```sh
curl -X POST -H "Authorization: Bearer wat_…" -H "Content-Type: application/json" \
  -d '{"mode":"read"}' https://example.com/weread/api/v1/accounts/me/runs
```

### MCP

支持 MCP（Model Context Protocol）的 AI 助手可以连接子路径下的 `mcp`（例如 `https://example.com/weread/mcp`），用 API 令牌认证（`Authorization: Bearer wat_…`），让助手查询打卡状态、开始阅读、读取与搜索笔记。例如 Claude Code：

```sh
claude mcp add --transport http weread https://example.com/weread/mcp --header "Authorization: Bearer wat_…"
```

| 工具 | 权限 | 说明 |
| --- | --- | --- |
| `list_accounts` | `read` | 能访问的账号的今日阅读、打卡、连续天数、运行与下次运行时间 |
| `get_account_status` | `read` | 一个账号的详细状态（同 `GET api/v1/accounts/:id`） |
| `list_recent_runs` | `read` | 最近的运行（`limit` 1–50） |
| `start_reading` | `run` | 开始阅读或仅登录（`mode`） |
| `stop_run` | `run` | 停止当前的运行 |
| `list_note_books` | `notes` | 笔记同步状态与有笔记的书 |
| `get_book_notes` | `notes` | 一本书的笔记（Markdown） |
| `search_notes` | `notes` | 搜索划线与想法 |
| `sync_notes` | `notes` | 立即同步笔记 |
| `get_weekly_report` | `notes` | 上周的阅读报告 |

- 工具按令牌的权限列出，没有权限的工具看不到也不能调用；`account_id` 在令牌只能访问一个账号时可以不填。
- 结果同时有文本（JSON 或 Markdown）与 `structuredContent`；没有权限、账号不存在、已在运行等作为工具错误（`isError: true`）返回，助手能读到原因。
- 传输：只支持 `POST`（`GET`、`DELETE` 返回 405，不提供服务端推送流），不使用 `Mcp-Session-Id`；协议版本 `2025-06-18` 与 `2025-03-26`，`MCP-Protocol-Version` 为其他值时 400；支持批量请求（最多 20 条）。
- 带 `Origin` 请求头（浏览器发起）时只接受与面板同源或 `PANEL_PUBLIC_URL` 的，防止 DNS 重绑定。
- 面板前面有 Cloudflare Access 等登录网关时，`api/v1/` 与 `mcp` 需要放行（它们用令牌认证），否则脚本与助手会被网关挡住。

### 安全

| 项目 | 做法 |
| --- | --- |
| 密码 | scrypt（N=16384, r=8, p=1）加盐哈希，比较使用定长时间比较；新密码至少 8 位 |
| 会话 | 32 字节随机令牌；cookie `wa_session` 为 `HttpOnly`、`SameSite=Strict`，经 HTTPS 访问或在 https 的 `PANEL_PUBLIC_URL` 的域名下访问时加 `Secure`（不依赖 `PANEL_TRUST_PROXY`，代理需转发 `Host`），`Path` 为面板子路径；请求带多个同名 cookie 时取第一个有效的，同主机其他应用设置的同名 cookie 顶不掉真实会话；7 天滑动过期，从登录起最长 30 天，cookie 最多每小时重新下发一次 |
| 会话持久化 | 会话写入 `sessions.json`（0600，原子写入；启动时把权限收紧为 0600），面板重启或升级后已登录的设备不必重新登录。文件中只有令牌的 SHA-256 哈希、创建与过期时间、登录方式与所用 passkey 的 ID，拿到文件也得不到可用的 cookie。登录后合并 1 秒内的变化再写入；退出与会话被撤销（退出其他设备、删除 passkey、关闭密码登录、修改密码）时立即写入，面板随后崩溃也不会让已退出的会话复活；续期只在过期时间比文件中的推后超过 1 小时时才写；面板停止时再写一次。启动时不恢复：已过期的、所用 passkey 已删除或在当前域名下不可用的（与登录时一致）、密码在停机期间变了（改了 `PANEL_PASSWORD` 或从备份恢复了 `panel.json`，按文件中的密码指纹判断）时用密码登录的、密码登录已关闭时用密码登录的（关闭密码登录时保留下来的当前会话带有 `keepWithoutPasswordLogin` 标记，仍然恢复）。恢复的会话需要重新验证（二次验证）才能进行敏感操作。文件不存在、损坏时当作没有保存的会话；写不进去（例如磁盘满、数据目录只读）时不影响登录，但会删除旧文件（避免其中已退出、已撤销的会话在重启后复活，代价是重启后需要重新登录）并记录警告，之后会话变化与面板停止时再试，写入成功后恢复正常；旧文件也删不掉时记录警告提示检查数据目录。登录失败计数、全局暂停与最近登录成功的 IP 仍只在内存中 |
| 退出其他设备 | 会话跨重启保留，重启面板不再能让其他设备退出：在“设置 › 登录与安全 › 已登录的设备”中点“退出其他设备”（需要二次验证），或修改面板密码（所有会话失效） |
| passkey | 公钥签名验证，域名与 origin 只取自 `PANEL_PUBLIC_URL`，要求用户验证；见上文“passkey” |
| 二次验证 | 添加、改名、删除 passkey 与切换密码登录要求 5 分钟内登录或二次验证过，防止被他人借用已登录的浏览器添加自己的 passkey、打开密码登录或改名误导；关闭密码登录要求用 passkey 验证 |
| 关闭密码登录 | 可选，见上文“关闭密码登录”；关闭后密码泄露也不能用来登录 |
| 登录限速 | 同一 IP 连续失败 5 次后锁定 30 秒，之后每次失败锁定时长翻倍，最长 15 分钟；上次失败 15 分钟后（且不在锁定中）从头计数。正在校验的请求预先占用失败名额：同一 IP 同时校验的请求数不超过距离锁定剩余的失败次数（锁定刚结束时为 1），并发突发不能多试，超出的请求 429（`retryAfter` 为 1 秒）；所有 IP 在 15 分钟内累计失败 100 次后暂停 15 分钟，暂停期间只有本次启动以来、最近 30 天内登录或二次验证成功过的 IP 可以用密码登录（仍按 IP 限速），未认证的请求不能借此挡住这些 IP；passkey 登录（含申请登录参数）与已登录会话的二次验证不受暂停影响，只按 IP 限速：passkey 猜不中，暂停只为分散的密码猜测而设。这份名单与暂停都只在内存中，面板重启后或管理员换了 IP 时密码登录仍可能被暂停挡住，用 passkey 登录或重启面板即可。密码与 passkey 的登录、二次验证以及修改密码时的当前密码共用同一套按 IP 的失败计数与锁定；只有密码登录与修改密码时的当前密码计入全局上限 |
| 密码哈希 | `panel.json` 中的哈希格式或参数无效（例如被手工改坏）时拒绝启动并提示恢复办法，校验时一律不通过 |
| API 令牌 | 见“API 令牌与 api/v1”：32 字节随机数，`panel.json` 中只存 SHA-256 哈希，只能访问 `api/v1` 与 `mcp`，按权限与账号限定；面板的管理接口（设置、配置、密钥、备份、令牌、passkey）只接受面板会话。修改面板密码与退出其他设备不影响令牌，不用的令牌请在设置中删除 |
| 跨站请求伪造 | 修改类请求必须带 `X-WA-Request: 1` 请求头且为 JSON，配合 `SameSite=Strict` |
| 响应头 | `Content-Security-Policy`（只允许同源脚本、样式与连接，禁止被嵌入；面板主页面额外允许 `'unsafe-eval'`，见“页面”）、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Permissions-Policy`（关闭摄像头、麦克风、定位等用不到的能力）；经 HTTPS 访问时（判断方式与会话 cookie 的 `Secure` 相同）`Strict-Transport-Security: max-age=15552000`（不含子域名）；接口响应与面板主页面、登录页 `Cache-Control: no-store` |
| 文件 | 新建的数据目录 0700（已有的不改）；`panel.json` 权限 0600，已有文件在启动时收紧；账号数据目录 0700，`cookies.json` 与登录二维码图片 0600（等同于登录状态）；初始密码不写入日志文件 |
| 容器 | 面板进程以 `node` 用户运行：入口脚本以 root 把数据目录本身与面板写入的 `panel.json`、`panel.json.bak`、`panel.lock`、`panel.log`、`panel.log.1`、`accounts/`、`runs/` 中不属于 `node` 的改过来后再降权，数据目录中的其他文件不改。镜像的 `HEALTHCHECK` 由 Docker 以镜像默认用户（root）执行，只请求本机的 `/healthz`，不读写数据目录 |

### 反向代理

面板应部署在自有反向代理之后，由代理提供 HTTPS。以 Nginx 子路径为例（面板设置 `PANEL_BASE_PATH=/weread/`、`PANEL_TRUST_PROXY=true`）：

```nginx
location /weread/ {
    proxy_pass http://127.0.0.1:26868/weread/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

# 实时推送：关闭缓冲，并让长连接不因读超时被断开（面板每 15 秒发送一次心跳）
location /weread/api/events {
    proxy_pass http://127.0.0.1:26868/weread/api/events;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

| 注意事项 | 说明 |
| --- | --- |
| 代理层数 | `PANEL_TRUST_PROXY` 填面板前面的代理层数。面板取 `X-Forwarded-For` 中从右往左数第 N 个地址作为客户端 IP，客户端自己伪造的部分会被忽略。层数必须与每一层都追加（`$proxy_add_x_forwarded_for`）的代理数一致：填多了，或某一层原样转发收到的 `X-Forwarded-For`，面板取到的就是客户端自己填的地址，按 IP 限速失效 |
| Cloudflare | 源站前有 Cloudflare 时，在 Nginx 中用 `real_ip` 模块从 `CF-Connecting-IP` 取真实地址（`set_real_ip_from` 只列 Cloudflare 的网段，见 <https://www.cloudflare.com/ips/>），再用 `proxy_set_header X-Forwarded-For $remote_addr;` 覆盖转给面板，`PANEL_TRUST_PROXY=true`（1 层）；源站只允许 Cloudflare 的网段访问。不要直接用 `$remote_addr` 而不先取真实地址：那是 Cloudflare 节点的地址，所有访问者会共用几份失败计数 |
| 自查 | 从外网发一次 `curl -X POST -H 'X-WA-Request: 1' -H 'Content-Type: application/json' -H 'X-Forwarded-For: 203.0.113.1' -d '{"response":null}' https://<域名>/<子路径>/api/auth/passkey/login`，再看面板日志中“面板 passkey 登录失败”那一行记录的地址（同类日志每分钟最多一条）：是 `203.0.113.1` 说明面板取到的是客户端伪造的地址，层数或代理配置不对；是你的真实地址才正确 |
| 不信任代理时 | 忽略 `X-Forwarded-*` 请求头，按连接地址限速；cookie 只在请求的域名就是 https 的 `PANEL_PUBLIC_URL` 的域名时加 `Secure` |
| 只用 HTTPS | `PANEL_PUBLIC_URL` 是 https 地址时，这个域名只能经 HTTPS 打开：经 `http://<该域名>` 打开时 cookie 带 `Secure`，浏览器不保存，登录后会回到登录页。在代理上把 HTTP 跳转到 HTTPS |
| 端口映射 | 代理与面板在同一主机时映射为 `127.0.0.1:26868:26868`，不直接暴露到公网。设置了 `PANEL_TRUST_PROXY` 时面板端口只能让代理访问：能直连面板的客户端可以伪造 `X-Forwarded-For`，绕过按 IP 的登录限速，或冒充登录过的 IP 绕过全局暂停 |
| 额外防护 | 建议在代理层再加一层认证（Basic Auth、Cloudflare Access 等） |

### 关键约束

| 约束 | 说明 |
| --- | --- |
| 端口被占用 | 直接报错退出并提示通过 `PANEL_PORT` 更换，不自动换用其他端口 |
| 单实例 | 同一数据目录只能运行一个面板：启动时创建 `panel.lock`（记录主机名与进程号，每 10 秒更新修改时间），已被其他运行中的面板持有时报错退出。持有者进程已不存在、是本进程号（容器重启）或其他主机的锁超过 30 秒未更新时视为遗留并接管；正常停止时删除 |
| 只由面板写入 | `panel.json` 只由持有锁的面板写入；`run --account` 以只读方式读取 |
| 请求体 | 修改类请求带请求体时必须是 JSON；不带请求体（如删除账号、退出登录）时只需 `X-WA-Request` 请求头 |
| 停止信号 | 收到 SIGTERM / SIGINT 时结束进行中的运行（见“运行队列”），关闭服务后退出 |
| 日志 | 写入标准输出与 `<数据目录>/panel.log`；启动时把上一次的日志改名为 `panel.log.1`（只保留一份），崩溃重启后仍能看到上次退出前的日志。日志时间使用进程时区（容器的 `TZ`），与面板设置中的时区无关 |
| 空闲连接 | `keepAliveTimeout` 为 95 秒（`headersTimeout` 100 秒），长于 cloudflared、nginx 等反向代理常见的 60–90 秒，避免代理复用刚被面板关闭的连接时出现 502 |

<p align="center">
  <img src="./docs/tunesync-lockup.svg" alt="Tunesync" height="64" />
</p>

<p align="center">
  <strong>本地优先（Local-first / Self-hosted）的跨平台音乐与视频音乐歌单智能同步中心</strong><br/>
  QQ 音乐 · 网易云音乐 · Spotify · Apple Music · YouTube Music · Bilibili · YouTube · Tidal · Deezer · Qobuz · Navidrome · Jellyfin · Plex
</p>

<p align="center">
  <a href="https://github.com/listill/Tunesync/actions/workflows/ci.yml"><img src="https://github.com/listill/Tunesync/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/listill/Tunesync/actions/workflows/docker.yml"><img src="https://github.com/listill/Tunesync/actions/workflows/docker.yml/badge.svg" alt="Docker GHCR" /></a>
  <a href="https://github.com/listill/Tunesync/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-2563EB?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-10B981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/platforms-13%20%E4%B8%AA%E5%B9%B3%E5%8F%B0-0EA5E9?style=flat-square" alt="支持 13 个平台" />
  <img src="https://img.shields.io/badge/%E8%A7%86%E9%A2%91%E9%9F%B3%E4%B9%90-Bilibili%20%26%20YouTube-FB7299?style=flat-square" alt="视频音乐：Bilibili 与 YouTube" />
  <img src="https://img.shields.io/badge/MCP-58%20%E9%A1%B9%E5%B7%A5%E5%85%B7-0284C7?style=flat-square" alt="MCP Server" />
  <img src="https://img.shields.io/badge/encryption-AES--256--GCM-0F172A?style=flat-square" alt="AES-256-GCM" />
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

---

## 为什么选择 Tunesync？

Tunesync 是一款完全部署在用户自有设备（Mac / Linux / 群晖・飞牛 NAS / Docker / 公有云 VPS）上的跨平台歌单持续同步引擎，同时打通 **国内流媒体、海外流媒体、Hi-Res 无损平台、视频音乐平台（Bilibili / YouTube 主站）与本地 NAS 媒体库**。

不同于需要把账号交由第三方服务器保管的一次性付费搬家工具，Tunesync 专为**长期自动化同步**设计：率先将 **B 站收藏夹 / 稍后再看** 与 **YouTube 播放列表** 纳入原生双向音乐同步生态，内置 **录音室 / 现场 Live / 官方 MV 版本鉴别**、**中英日韩跨语种元数据对齐**、**曲库重复与映射偏差审计**、**下架变灰歌曲巡检救援**、**流媒体歌单 ↔ NAS 无损曲库联动** 以及 **防误删熔断保护**。

### 核心优势对比

| 能力维度 | Tunesync（本地自托管） | 常见云端歌单搬家工具 |
| --- | --- | --- |
| **账号与数据隐私** | 100% 本地 SQLite + AES-256-GCM 静态加密 | 凭证与歌单托管在第三方云端服务器 |
| **平台覆盖广度** | 国内外主流平台（含 Hi-Res）+ **2 大视频平台（B 站 & YouTube 主站）** + 3 大 NAS 库 + Discogs | 不支持视频网站听歌同步，国内与 NAS 支持薄弱 |
| **同步拓扑模式** | `APPEND_ONLY`、`MIRROR`、真三方 `BIDIRECTIONAL`、`1 → N`、`N → 1` | 多为单向或受限付费同步 |
| **版本与视频智能** | Studio / Live / 官方 MV 策略、歌手官号与唱片公司优先、高清画质门控、OpenCC & AI | 仅按标题粗匹配（容易误匹翻唱/低清搬运） |
| **曲库审计与救援** | 重复/多版本/劣质翻唱/映射偏差批量审计 + 下架巡检 + 一键安全替换 | 普遍缺失 |
| **备份与灾备迁移** | 本地滚动归档 + WebDAV 定时备份 + 独立口令加密 | 无可移植加密备份 |
| **费用与协议** | 免费开源（`AGPL-3.0`），无曲目数量上限 | 按月付费订阅与单次条数限制 |

---

## 核心亮点：视频网站音乐生态（Bilibili & YouTube 主站）

越来越多听众习惯直接把 **B 站** 和 **YouTube** 当作日常音乐播放器：免去多平台会员付费墙、冷门曲库与现场版本极其齐全，更有 **索尼音乐中国、华纳音乐中国、环球音乐中国、杰威尔音乐、THE FIRST TAKE** 等唱片公司与歌手官号直接上传高码率原版音源与 4K 官方 MV。

Tunesync 将视频网站直接纳入跨平台同步体系，支持音乐 App（QQ 音乐、网易云、Spotify、Apple Music 等）与 **B 站收藏夹 / 稍后再看 (`toview`)**、**YouTube 播放列表 / 稍后观看 (`WL`) / 赞过的视频 (`LL`)** 之间的持续双向同步与统一管理。

### 为什么能精准搜到“好听的官方版本”，而不是满屏翻唱与杂音？

- **歌手本人官号与唱片公司优先**：自动识别并优先采纳**歌手本人官方频道 / 蓝 V 官号**（如 Vevo、Topic、歌手认证号），同时内置经核验真实 UID / Channel ID 的官方唱片公司与优质音乐号快捷预设（**索尼音乐中国**、**华纳音乐中国**、**环球音乐中国**、**杰威尔音乐**、**华研国际**、**THE FIRST TAKE** 等）。
- **多偏好 UP 主优先级排序 + 黑名单屏蔽**：支持为每条同步规则配置多个偏好 UP 主 / 频道并自由拖拽调整优先级（`#1`、`#2`...），同时支持配置 **UP 主 / 频道黑名单**，彻底屏蔽不想匹配的搬运号或特定账号。
- **4 种内容偏好模式**：按规则灵活选择 `录音室原版音频 (STUDIO_AUDIO)`、`官方 MV (OFFICIAL_MV)`、`现场 Live / 演唱会 (LIVE_CONCERT)` 或 `不限版本 (ANY)`，自动压低音响外放再收音视频与非原唱翻唱的权重。
- **画质门控 + 严格时长保护 + 综合质量排序**：
  - 内置 **清晰度门控（默认 720p+ / 可选 1080p+）**，自动拒收 240p/360p 糊画质低码率老搬运，找不到高质量版本宁可待审核也不硬塞。
  - **严格时长偏差窗口**自动过滤夹杂解说、片头废话或串烧合集的异常视频；优先选择单 P 视频，并综合考量播放量、视频分区、标签（MV / 音乐现场 / 翻唱）与标题信息。
- **专属「视频音乐库」管理页面、官嵌试播、追更与合集/章节拆解**：集中浏览已连接的 B 站收藏夹与 YouTube 播放列表，支持**前后端双层缓存秒切 Tab**、分页浏览、**B 站 / YouTube 官方 `<iframe>` 内嵌播放器即时试播对比**（不下载或触碰音视频流）、失效/下架视频标红提醒与**一键安全替换视频**；内置 **UP 主 / YouTube 频道新作追更同步**，以及 **B 站 UP 主合集 (`/lists`)、多 P 专辑与 YouTube 演唱会时间轴章节拆解**，一键提取单曲清单匹配导入音乐 App 或导出 M3U8。
- **深度防风控与稳定性工程**：B 站内置 WBI 签名与 `bili_ticket` 自动刷新、读写通道独立风控冷却（写入触发 412 不影响正常浏览）、静默 `v_voucher` 软风控识别、退避自动续传与连续空搜索熔断；YouTube 支持多 `SAPISIDHASH` 鉴权与精确错误诊断。

---

## 界面预览

> 以下示例截图均采自完全隔离的合成演示环境，不含任何真实用户隐私数据；全站支持 **浅色 / 深色主题** 及 **简体中文 / English 双语一键切换**。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/dashboard-light.png" alt="Tunesync 总览仪表盘（浅色）" />
      <br/><sub><b>总览仪表盘（浅色）</b>：多平台健康度监控、一键快捷同步与实时 SSE 日志终端</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/library-grid-dark.png" alt="我的曲库网格视图（深色）" />
      <br/><sub><b>我的曲库（深色）</b>：跨平台曲目智能去重、多版本折叠收纳、30 秒试听与双语歌词</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/rules-light.png" alt="同步规则管理（浅色）" />
      <br/><sub><b>同步规则（浅色）</b>：支持双向、镜像、多源聚合（N → 1）、实时差异对比与 Dry Run</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/insights-light.png" alt="曲库洞察统计（浅色）" />
      <br/><sub><b>曲库洞察（浅色）</b>：ECharts 同步活跃度遥测、平台覆盖率对比与版权缺口统计</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/dead-tracks-dark.png" alt="下架与变灰巡检（深色）" />
      <br/><sub><b>曲库巡检（深色）</b>：自动发现无版权 / 地区受限 / 已下架曲目并一键跨平台救援</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/transfer-light.png" alt="歌单导入与导出（浅色）" />
      <br/><sub><b>导入与导出（浅色）</b>：支持 M3U8/CSV/文本、主流音乐 App 分享链接与 Discogs 黑胶/CD 收藏</sub>
    </td>
  </tr>
</table>

---

## 支持的平台与生态

### 在线流媒体平台（8 个）

| 平台 | 接入方式 | 读公开/私密歌单 | 写入/删歌/建单 | 特性说明 |
| --- | --- | :---: | :---: | --- |
| **QQ 音乐** | 公开免登 / 浏览器 Cookie | ✅ | ✅（Cookie） | 支持「我喜欢」与自建歌单，自动解析歌单分享链接与数字 ID |
| **网易云音乐** | 公开免登 / 浏览器 Cookie | ✅ | ✅（Cookie） | 纯 `node:crypto` 实现 `weapi` 签名（零额外依赖），支持多网关搜索容灾 |
| **Spotify** | OAuth 2.0 PKCE（可选网页加速 cURL） | ✅ | ✅ | 完整适配 2026 Web API（`/items`、`limit <= 10`），内置 `snapshot_id` 缓存与 429 冷却熔断 |
| **Apple Music** | 浏览器 Web Token | ✅ | ✅ | 无需 $99 开发者账号；25 条批量 ISRC 检索、区域版权精准校验 |
| **YouTube Music** | 官方 OAuth 2.0 混合 / Cookie 或 cURL / 公开免登 | ✅ | ✅ | 支持官方 OAuth 2.0 自动续期（告别 Cookie 秒过期）或 InnerTube 直连，支持「喜欢的音乐 (`LM`)」与首页合辑自动归档 |
| **Tidal** | OAuth 2.0 PKCE | ✅ | ✅ | 接入官方 OpenAPI v2，支持原生 ISRC 检索与 Hi-Res 曲库同步 |
| **Deezer** | 公开免登 / Access Token | ✅ | ✅（Token） | 支持直接 ISRC 曲目定位与公开/个人歌单同步 |
| **Qobuz** | User Auth Token / 账密换 Token | ✅ | ✅ | 接入 Qobuz Hi-Res API v0.2，支持 ISRC 检索与无损曲库对齐 |

### 视频音乐平台（2 个，免会员听全曲库）

| 平台 | 接入方式 | 读取收藏夹/列表 | 写入/删视频/建单 | 特性说明 |
| --- | --- | :---: | :---: | --- |
| **Bilibili（B 站）** | 浏览器 Cookie / Copy as cURL | ✅ | ✅ | 支持收藏夹与「稍后再看 (`toview`)」，内置唱片公司官方 UID 预设、高清画质门控、WBI + `bili_ticket` 与读写分离风控冷却 |
| **YouTube（主站）** | 官方 OAuth 2.0 混合 / Cookie 或 cURL / 公开免登 | ✅ | ✅ | 官方 Data API v3 自动续期写入 + 免配额搜索，或 Cookie 读写「稍后观看 (`WL`)」与「赞过的视频 (`LL`)」，官号/MV 优先 |

### 本地无损媒体库（3 个，零限流、不封号）

| 平台 | 接入方式 | 双向歌单读写 | 速率限制 | 特性说明 |
| --- | --- | :---: | :---: | --- |
| **Navidrome** | OpenSubsonic API（加盐 MD5 Token） | ✅ | 无限制（本地） | 将在线流媒体收藏自动同步至 NAS 无损曲库；支持缺曲 Webhook 联动与外部入库后即时回补 |
| **Jellyfin / Emby** | API Key + User ID | ✅ | 无限制（本地） | 完整双向歌单读写，适配自建影音媒体中心 |
| **Plex** | `X-Plex-Token` + 音乐库 Section | ✅ | 无限制（本地） | 原生 Plex 音乐库检索、自动建单与曲目增删同步 |

### 实体唱片、导入导出与元数据生态

- **Discogs**：绑定个人 Token，将黑胶 / CD **实体收藏（Collection）**、**心愿单（Wantlist）** 或单张唱片展开为曲目清单，一键匹配写入任意流媒体或 NAS 歌单。
- **MusicBrainz**：开放免费元数据增强（WS/2），自动补全 ISRC 编码并辅助鉴别录音室/现场版本。
- **免登分享链接解析**：直接粘贴 **QQ 音乐、网易云音乐、Spotify、Apple Music、YouTube Music、汽水音乐、Tidal、Deezer、Qobuz** 公开歌单以及 **B 站收藏夹 / UP 主合集 (`/lists`) / 多 P 视频**、**YouTube 播放列表 / 演唱会章节** 即可解析导入，导出视频歌单支持自动清洗画质/MV 后缀。
- **本地音乐目录直扫与 Apple Music XML 双向互导**：零依赖直接扫描挂载目录中的 **FLAC / ALAC / MP3 / M4A / OGG / Opus / WAV** 元数据标签（无需额外部署媒体服务器），支持流媒体歌单比对一键生成带真实路径的本地 `.m3u8` 与正版待购清单（Bandcamp / Qobuz / Discogs）；完整支持 **Apple Music / iTunes `Library.xml`** 多歌单双向导入导出。
- **多源同步歌词**：接入 **LRCLIB**、**网易云音乐**（含双语翻译）与 **QQ 音乐** 同步 LRC 歌词，并在本地 SQLite 持久化缓存。

---

## 核心特性

### 1. 多种同步拓扑与防误删保护
- **单向只增（`APPEND_ONLY`）**：写前自动查重，仅追加新增曲目，绝不删除目标歌单已有歌曲。
- **主从镜像（`MIRROR`）**：源歌单删歌时同步移除目标歌单中由 Tunesync 写入的对应曲目（不误删手动收藏），内置可配置 **防清空熔断保护**（默认 30% 比例阈值 + 空源保护）。
- **真双向同步（`BIDIRECTIONAL`）**：基于三方快照差分实现两端新增与删除互相同步（`A ↔ B`），杜绝死循环与重复写入，支持反向审核写回与双端独立熔断。
- **一对多（`1 → N`）与多源聚合（`N → 1`）**：支持一个主歌单分发到多个目标平台，或将多个不同平台歌单持续汇聚去重写入同一个目标总歌单。
- **智能动态歌单（Smart Rules）**：基于本地曲库的标签、版本类型（如全部 Live 现场）、语种、年代、时长、歌手、星标与平台动态筛选，持续自动派生并同步到任意音乐或视频平台歌单。
- **时效性官方歌单自动永久归档**：自动发现 **网易云每日推荐 / 私人雷达、Apple Music 专属推荐精选、YouTube Music 首页合辑、Deezer Flow、QQ 音乐官方雷达与 Spotify Discover Weekly / Release Radar**（亦支持手动粘贴任意动态歌单链接），以 `APPEND_ONLY` 只增模式定期去重归档，防止官方刷新覆盖。
- **凭证原位更新与最小化裁剪（Cookie Sanitizer）**：粘贴 Cookie / cURL 落库前自动裁剪无关追踪字段并透明展示保留明细；过期后可直接在原账号刷新凭证或修改备注，不断开已有同步规则与曲目映射。

### 2. 版本智能鉴别、跨语种匹配与可插拔 AI
- **按规则配置版本策略**：`优先录音室版` / `优先现场版` / `保持原版本` / `严格录音室版` / `严格现场版`。
- **中英日韩智能对齐**：内置简繁体归一化（`opencc-js`）、外语歌名中文译名剥离、ISRC 预匹配、MusicBrainz 增强与中英文艺名对照。
- **可插拔 AI 重排引擎**：
  - **关闭 AI**：纯确定性规则 + ISRC + 别名库运行，零外部 AI 请求。
  - **本地 Ollama**：离线隐私免费，推荐 `qwen2.5:3b` / `qwen2.5:7b`。
  - **OpenAI 兼容 API**：支持 OpenAI、Gemini、DeepSeek 等任意兼容接口。

### 3. 我的曲库、曲库审计、曲库洞察与下架巡检
- **我的曲库（My Library）**：支持 **曲目 / 歌手 / 专辑** 三维度视图、语种/年代/时长/平台覆盖缺口高级筛选、**已缓存歌词全文检索**、自定义标签与 AI 批量分类打标、悬浮批量整理工作台（加标签/星标/归档/批量入单）、30 秒试听与多源双语歌词。
- **曲库审计与偏差清理（Library Audit）**：一键扫描任意音乐歌单或视频收藏夹中的**完全重复、相似多版本、劣质翻唱/降速版**与**跨平台映射偏差**；支持批量勾选移除、对误报项一键点击「**确认无偏差**」（自动学习中英文艺名对照表持久化），并在同步写入前前置拦截明显跑偏的歌手/时长/翻唱候选。
- **视频音乐库（Video Music Library）**：专为 B 站与 YouTube 打造的独立视图，支持双层缓存秒切 Tab、官嵌播放器即时试播对比、UP 主 / 频道追更、合集/多 P/章节拆解以及先加后删的安全替换视频。
- **曲库洞察与听歌画像（Insights & Scrobble）**：基于 **ECharts** 打造同步活跃度趋势、平台覆盖率、版权缺口统计，并原生联动 **ListenBrainz（免费免 Key）与 Last.fm** 公开听歌记录，交叉计算高频曲目曲库覆盖率，一键生成「月度高频循环」「年度回味歌单」同步至任意平台。
- **下架 / 变灰巡检（Dead Track Monitor）**：定时扫描歌单中无版权、地区受限或已删除曲目，推送异常通知，并支持一键在当前平台或其他已绑定平台检索替换（自动检查目标歌单是否已存在）。

### 4. 实时差异对比、导入导出与审核队列
- **实时歌单 Diff 与安全去重**：直观查看缺失曲目、目标独有曲目及重复/多版本副本，一键安全去重（同 ID 重复项安全保留 1 首）与重同步。
- **通用歌单导入 / 导出**：支持 `.m3u8` / `.csv` / 纯文本、主流音乐 App 公开分享链接与 Discogs 黑胶/CD 收藏导入（支持 AI 辅助匹配），并可一键导出 `.m3u8` / `.csv` / Markdown。
- **高效审核队列**：支持 **Shift + 点击** 区间连选、快捷筛选（`≥80%`）、按阈值一键批准以及行内手动检索目标曲库替换。

### 5. 安全防护、定时自动备份与消息推送
- **本地 AES-256-GCM 静态加密**：所有平台凭证、Cookie、OAuth Token 与 API Key 均在本地加密存入 SQLite（WAL 模式）。
- **定时自动备份（本地滚动留档 + WebDAV）**：支持按天/按周定时备份至本地滚动目录，并同步上传至 **WebDAV**（群晖/飞牛 NAS、Alist、Nextcloud、坚果云），支持 **`scrypt + AES-256-GCM` 独立口令加密**，安心存放于公有云盘。
- **访问密码与桌面锁屏界面**：可在「系统设置 → 安全防护」中启用或通过 `TUNESYNC_PASSWORD` 启动强制接管，采用 `scrypt` 哈希、`HMAC-SHA256` 签名 `HttpOnly` Cookie、HTTPS 自动 `Secure`、单 IP 防爆破限流与一键踢出全部设备。
- **多通道通知推送**：内置 **Webhook（飞书 / 钉钉 / Discord / Slack）**、**Telegram Bot**、**Bark (iOS)** 以及面向自建曲库自动化的 **缺曲 Webhook**。
- **中英文双语与亮暗主题**：全站原生支持 **简体中文 / English** 一键切换与 **浅色 / 深色** 主题持久化记忆。
- **语义化版本与在线检查更新**：遵循 SemVer（`X.Y.Z`）版本规范，内置 GitHub Releases 自动检查更新与发布说明直达。

---

## MCP 服务端（AI 自动化托管）

Tunesync 原生支持 **Model Context Protocol (MCP)**，内置 **58 项工具、3 项资源（`tunesync://status`、`tunesync://rules`、`tunesync://insights`）与 3 项工作流预设指令**，支持通过 **Antigravity**、**Claude Desktop**、**Cursor**、**Windsurf** 等 AI 客户端用自然语言自动化管理全部核心能力。

### MCP 工具能力矩阵

| 功能域 | 工具数 | 核心工具 |
| --- | :---: | --- |
| **账号与歌单** | 8 | `list_accounts`、`add_account`（13 平台接入）、`update_account_credentials`、`check_account_health`、`get_oauth_url`、`list_playlists`、`create_playlist`、`delete_account` |
| **同步、智能歌单与时效归档** | 16 | `list_sync_rules`、`create_sync_rule`、`run_sync`、`diff_and_deduplicate_rule`、`list_smart_playlists`、`preview_smart_playlist`、`create_smart_playlist`、`run_smart_playlist`、`discover_ephemeral_playlists`、`create_ephemeral_archive` 等 |
| **审核、审计与下架救援** | 11 | `list_reviews`、`batch_approve_reviews`、`scan_dead_tracks`、`replace_or_ignore_dead_track`、`scan_library_audit`、`clean_library_audit_items`、`confirm_library_audit_match` 等 |
| **视频音乐、追更与章节拆解** | 7 | `list_video_library_items`、`search_video_candidates`、`replace_video_library_item`、`block_video_creator`、`list_creator_subscriptions`、`create_creator_subscription`、`parse_video_chapters` |
| **曲库整理、听歌画像、本地目录与导出** | 16 | `query_library`、`organize_library_tracks`、`auto_tag_library_tracks`、`get_scrobble_insights`、`sync_scrobble_playlist`、`list_local_music_folders`、`scan_local_music_folder`、`match_playlist_to_local_folder`、`parse_playlist_source`（含 XML）、`export_playlist`（含 XML）、`trigger_auto_backup` 等 |

### 接入方式一：内置 Streamable HTTP（`POST /mcp`，推荐）

在「**系统设置 → MCP 接入**」一键开启（或设置环境变量 `TUNESYNC_MCP_TOKEN`），复制 Bearer Token 后填入 AI 客户端配置：

```json
{
  "mcpServers": {
    "tunesync": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ts_mcp_your_token_here"
      }
    }
  }
}
```

### 接入方式二：独立 `stdio` CLI 桥接器（`packages/mcp`）

面向仅支持本地 `stdio` 的桌面客户端（如 Claude Desktop），在项目根目录执行一次 `pnpm build` 后即可桥接本地或远程 Tunesync 实例：

```json
{
  "mcpServers": {
    "tunesync": {
      "command": "node",
      "args": ["/path/to/Tunesync/packages/mcp/dist/cli.js"],
      "env": {
        "TUNESYNC_URL": "http://127.0.0.1:3000",
        "TUNESYNC_MCP_TOKEN": "ts_mcp_your_token_here"
      }
    }
  }
}
```

### 常用 AI 对话示例

- *「帮我检查现在有哪些歌单里的曲目变灰或无版权了，去 Spotify 和 Apple Music 找一下可用替代版本，列出清单给我确认后再替换。」*
- *「帮我检查 QQ 音乐到 Spotify 这条规则有没有重复歌或多版本副本，先 Dry Run 预览，确认无误后保留主版本安全去重。」*
- *「把待审核队列里匹配度 ≥ 85% 的曲目一键批量批准，然后触发一次加密备份。」*
- *「基于最近 30 天的数据，帮我写一份跨平台同步覆盖率、常听歌手与版权缺口健康报告。」*

### MCP 安全防护设计

- **独立加密 Bearer Token**：令牌经 AES-256-GCM 加密落库，支持在「系统设置 → MCP 接入」随时一键轮换（也支持通过 `TUNESYNC_MCP_TOKEN` 环境变量接管）。
- **只读安全模式**：在设置页开启只读模式（或设置 `TUNESYNC_MCP_READ_ONLY=true`）后，自动锁定全部写入/删歌类工具，仅保留查询、Diff、统计与 Dry Run 预览能力。
- **零明文凭证回传**：MCP 永不向大模型返回明文 Cookie、OAuth Token 或 API Key，且永久屏蔽含凭证备份导出与整库覆盖重置接口。

---

## 快速启动

### 方式一：Docker / GHCR 预构建镜像（推荐，支持 `amd64` 与 `arm64`）

无需克隆源码或本地编译，直接拉取多架构镜像（完美支持 x86 Linux 服务器、群晖/飞牛 NAS、Apple Silicon 与树莓派）：

```bash
docker run -d \
  --name tunesync \
  --restart unless-stopped \
  -p 3000:3000 \
  -v "$(pwd)/data:/app/data" \
  ghcr.io/listill/tunesync:latest
```

或使用 Docker Compose 编排启动：

```bash
git clone https://github.com/listill/Tunesync.git
cd Tunesync

# 拉取预构建 GHCR 镜像并后台启动（如需本地源码构建可加 --build）
docker compose pull && docker compose up -d

# 查看日志
docker compose logs -f

# 停止服务
docker compose down
```

启动后浏览器访问 `http://127.0.0.1:3000` 即可使用。

> **Docker 提示**
> - **连接宿主机 Ollama**：在「系统设置 → AI 引擎」中将 Base URL 设为 `http://host.docker.internal:11434/v1`。
> - **网络代理**：如需通过代理访问海外平台，可在 [docker-compose.yml](./docker-compose.yml) 中取消 `HTTP_PROXY` / `HTTPS_PROXY` 注释。

### 方式二：本地源码运行（Node.js 22+ & pnpm 9+）

```bash
# 1. 安装依赖
pnpm install

# 2. 开发模式（同时启动 Fastify API :3000 与 Vite Web UI :5173）
pnpm dev

# 3. 生产构建并单端口运行（http://127.0.0.1:3000）
pnpm build
pnpm start

# 4. 运行全部单元测试与端到端集成测试
pnpm test
```

### 公有云 / VPS 部署建议

如需部署在公网 VPS、云服务器或通过域名远程访问：

```bash
HOST=0.0.0.0 \
PORT=3000 \
TUNESYNC_PASSWORD="你的高强度密码" \
SPOTIFY_REDIRECT_URI="https://music.example.com/api/auth/spotify/callback" \
TIDAL_REDIRECT_URI="https://music.example.com/api/auth/tidal/callback" \
pnpm start
```

- 建议前置 **HTTPS 反向代理**（Caddy / Nginx / Cloudflare Tunnel），并透传 `X-Forwarded-Proto: https` 与 `X-Forwarded-For`，系统会自动为会话 Cookie 开启 `Secure` 标记并按真实客户端 IP 执行防爆破限流。
- 如忘记在界面中设置的密码，直接通过环境变量设置 `TUNESYNC_PASSWORD` 并重启服务即可接管重置。

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址（Docker / 公网访问设为 `0.0.0.0`） |
| `PORT` | `3000` | Web UI 与 REST API 统一端口 |
| `DATA_DIR` | `./data` | SQLite 数据库、`.master.key` 与滚动备份 `backups/` 目录 |
| `TUNESYNC_MASTER_KEY` | *(首次自动生成)* | 可选 32 字节 Hex 或口令，用于本地 AES-256-GCM 凭证加密 |
| `TUNESYNC_PASSWORD` | *(默认关闭)* | 可选全局访问密码（配置后启动即强制开启锁屏验证） |
| `SPOTIFY_REDIRECT_URI` | `http://127.0.0.1:3000/api/auth/spotify/callback` | Spotify OAuth 2.0 PKCE 回调地址 |
| `TIDAL_REDIRECT_URI` | `http://127.0.0.1:3000/api/auth/tidal/callback` | Tidal OAuth 2.0 PKCE 回调地址 |
| `TUNESYNC_MCP_TOKEN` | *(界面内管理)* | 可选 MCP Bearer Token（配置后由环境变量接管并启用 `/mcp`） |
| `TUNESYNC_MCP_READ_ONLY` | `false` | 可选设为 `true` 强制将 MCP 锁定为只读模式 |
| `HTTP_PROXY` / `HTTPS_PROXY` | *(未设置)* | 可选出站代理地址 |

---

## 目录结构

```text
Tunesync/
├── packages/shared      # 前后端共享 TypeScript 类型与 Zod 校验 Schema
├── packages/mcp         # 独立 stdio MCP CLI 桥接包 (@tunesync/mcp)
├── apps/server          # Node.js + Fastify + Drizzle/SQLite + 13 平台适配器与 /mcp 服务
│   ├── src/adapters/    # QQ 音乐、网易云、Spotify、Apple Music、YouTube Music、Bilibili、
│   │                    # YouTube、Tidal、Deezer、Qobuz、Navidrome、Jellyfin、Plex
│   ├── src/core/        # 同步引擎、匹配器、视频匹配器、版本分类、我的曲库、曲库审计、
│   │                    # 统计洞察、歌词、下架巡检、导入导出、Discogs、定时备份、鉴权
│   └── src/routes/      # REST API、视频库缓存路由、同源试听代理与 SSE 实时进度流
├── apps/web             # React 19 + Vite 6 + Tailwind CSS v4 + ECharts 6 管理界面
│   └── src/locales/     # 强类型 zh-CN / en-US 双语语言包
├── docs/                # 品牌图标与脱敏 UI 示例截图
├── Dockerfile           # 多阶段多架构容器镜像构建文件
└── docker-compose.yml   # 一键自托管部署编排文件
```

---

## 技术栈

- **后端**：TypeScript、Node.js 22+、Fastify、Drizzle ORM、`better-sqlite3`、Zod、`croner`、`opencc-js`
- **前端**：React 19、Vite 6、Tailwind CSS v4、ECharts 6、Lucide Icons
- **测试与 CI**：Vitest（12 个测试套件共 142 项单元与端到端集成测试，覆盖 B 站/YouTube 视频同步、曲库审计、MCP 协议端到端测试与前端 AST 零硬编码语言包校验）

---

## 参与贡献

欢迎提交 Bug 反馈、功能建议或新平台适配器 PR！请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 合规与免责声明

- **非官方独立项目**：Tunesync 为个人发起的非商业、本地自托管开源工具，与 **QQ 音乐（腾讯音乐娱乐集团）**、**网易云音乐**、**Spotify**、**Apple Music / iTunes (Apple Inc.)**、**YouTube / YouTube Music (Google LLC)**、**Bilibili（哔哩哔哩）**、**Tidal**、**Deezer**、**Qobuz**、**汽水音乐**、**Navidrome**、**Jellyfin**、**Plex**、**Discogs**、**MusicBrainz** 及 **LRCLIB** 均无任何隶属、赞助、合作或官方背书关系。
- **商标与品牌归属**：界面及文档中出现的所有第三方产品名称、商标及品牌图标均归各自权利人所有，仅用于标识兼容平台与说明跨平台同步能力。
- **不存储与不分发版权音视频**：本项目仅读取与同步歌单/收藏夹元数据（歌名、歌手、专辑、ISRC 与歌单/视频条目关联），试听功能仅调用第三方公开目录提供的 30 秒官方片段；项目**不提供**任何完整版权音频或视频的抓取、下载、转码、托管或分发能力，也不绕过任何数字版权保护（DRM）或付费墙。
- **使用合规责任**：所有账号授权、API 调用、凭证存储与歌单同步操作均在用户自有设备本地执行，请严格遵守各音乐平台的服务条款（Terms of Service）及所在地法律法规，因不当使用产生的风险由使用者自行承担。

---

## 开源协议

本项目基于 [**GNU Affero General Public License v3.0 (AGPL-3.0)**](./LICENSE) 协议开源。

您可以在 AGPL-3.0 协议条款下自由使用、学习、修改与自托管本项目；若您修改了源代码并作为网络服务向他人提供访问，须依据协议向用户开放对应的完整源代码。

<p align="center">
  <sub>© 2026 Tunesync Contributors · 基于 <a href="./LICENSE">AGPL-3.0</a> 协议开源</sub>
</p>

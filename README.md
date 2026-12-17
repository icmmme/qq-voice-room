# QQ Voice Room

一个基于 OneBot v11 的独立 QQ 群聊实验项目：让两个拥有独立公开人设的 AI 角色作为群友共处一室。支持单 `@` / 双 `@` 顺序回复、自然插话、低延迟自主联网检索与链接解读、多模态看图与近期图片追问、L1–L4 作用域分层记忆、每日跨领域技术词卡、运行态项目自知、Fish Audio 语音合成，以及双号互助自愈与移动端扫码门户。

## 核心能力

- **双风格模式（主模式 + 娱乐模式）与投递策略**：默认主模式采用字节级稳定的极简同侪风 System Prompt 与按本轮可用工具动态渲染的单一工具契约（规则由结构化 section 按「本轮工具 / 风格模式 / 是否主动插话」门控渲染，同一回合形态下字节不变以命中前缀缓存）；通过 `/room fun on` 或房主自然语言指令可切换显式娱乐模式，恢复完整二次元人设并默认关闭 Thinking。支持 `@` 单个或同时 `@` 两个角色按顺序回复；短聊天保持自然气泡 + 可选 Fish Audio 语音（`deliveryMode: "both"`），长篇分析与深度解读自动打包为 QQ 合并转发卡片（零语音）。
- **自主联网与低延迟解读**：直接 `@` 请求自主配备 `web_search`（Exa → Tavily → Bocha 自动降级，5s 单源超时 + 1.5s 对冲竞速 + 4 分钟脱敏 LRU 缓存）与 `web_fetch`（GitHub REST API、FxTwitter、Jina Reader 与 HTML 回退，15 分钟脱敏 LRU 缓存，内置 SSRF 防护与预算压缩）；采用保守深研分档、工具调度轮强制关闭 Thinking（仅终轮/无工具深度轮恢复），单轮最多 3 轮工具调用，并内置 DSML/工具标记泄漏单次重试防护。
- **L1–L4 分层记忆与群聊看图**：L1 近期群聊窗口（带时间隔断、7 天清理与语音播报文本去重，因长度或隔断未带入的更早消息会显式标注条数；滑出窗口的行由后台压缩成一份滚动摘要，放在近期群聊之前随 user message 注入，不进 System Prompt）、L2 只读本群历史检索工具 `history_search`、L3/L4 空闲仅针对群友个人的增量后台蒸馏（防止外部开源项目或过时自述污染群记忆，全群共识专留 `/room remember`；每条画像归入在学/目标/偏好/近况/某领域水平五类固定分类之一，每条记忆记录它依据的聊天行，`/room forget` 软删除后同一段聊天不会再次被蒸馏成同一条事实）、画像优先冷启动 Prompt 组装与房主可控 `room-memory.json`；默认开启主模型多模态看图（也支持独立 `PA_VISION_MODEL`），图片仅在内存流转不落盘、不写入 SQLite，支持 10 分钟内的「刚才那张图」追问。
- **每日跨领域技术词卡**：每天 08:00（`Asia/Shanghai`）按领域 LRU 轮换推送 2 张 1560px 浅暖白社论风长图（Satori + Resvg 子进程隔离渲染 + 原生 SVG 图解）；支持 Antigravity 定时主生成＋视觉验图并通过 loopback `/internal/digest/publish` 桥接发群（`npm run digest:agy`），服务端保留定时兜底，支持 `npm run digest:preview` 本地预览。
- **项目自知与热更新 Skills**：`skills/<name>/SKILL.md` 及 `skills/project-meta/{overview.md,changelog.md}` 支持按修改时间热重载；内置常驻受信运行态概览与按需只读工具 `project_info`（默认 `summary` 即包含完整公开架构 `overview.md` 与模型快照，自动脱敏内部路由名并强制高于记忆/闲聊的真相源优先级），发版时自动打包脱敏 `release-manifest.json`。
- **双号高可用与扫码自愈**：支持 60s `get_status` 僵尸号探测与主控自动切换、双号私聊互助发登录二维码（`/room qr`）、私有网卡 `ROOM_WS_HOST` 绑定，以及独立的 `qr-portal` 移动端扫码门户（支持 PushPlus / Server酱微信推送）。

## 快速开始（离线演示与全量测试）

需要 **Node.js >= 24.0.0**。Windows PowerShell 如拦截 `npm.ps1`，请改用 `npm.cmd`：

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run ci:hygiene
npm.cmd test
npm.cmd run demo
```

离线演示会向两个虚构角色发出双 `@` 请求并走完 V2 生命周期队列；模型与消息回执均为本地模拟，无需 API Key、QQ 账号或 TTS。

## QQ 测试群接入参考

1. 复制 `.env.example` 为 `.env`，将 `examples/voice-room/` 复制到 `local/voice-room/`。把 `ROOM_CONFIG` 设为 `local/voice-room/room.example.json`，在 JSON 中填写群号、房主 QQ 号、两个角色各自账号信息及独立 `dataDir`（公开人设路径相对于该 JSON）。
2. 在 `.env` 中配置模型接口（`PA_BASE_URL`、`PA_MODEL`、`PA_API_KEY`，可选配 `PA_FALLBACK_BASE_URL` / `PA_FALLBACK_MODEL` / `PA_FALLBACK_API_KEY` 作为主路异常时的备用回退路线）与两组独立的 `ROOM_QQ_*_TOKEN`；可选配置联网搜索密钥（`EXA_API_KEY` / `TAVILY_API_KEY` / `BOCHA_API_KEY`）、独立视觉模型（`PA_VISION_MODEL`）、Fish Audio（`FISH_*`，并将 `deliveryMode` 改为 `both`）或每日技术词卡（`DIGEST_*`）。
   - `PA_CONTEXT_WINDOW`：模型的上下文窗口，不设时默认 32768。**这个默认值远小于多数模型的实际窗口**（本地 Magpie 网关的 `group/voice-room` 声明为 1000000），不配就等于只用了模型能力的一小部分。
   - `PA_CONTEXT_WINDOW_VERIFIED`：声明上面这个值已经核对过。**不设它，窗口会被静默砍到 65536**；超过 262144 时不设则启动报错。两个变量要一起设，例如 `PA_CONTEXT_WINDOW=128000` 与 `PA_CONTEXT_WINDOW_VERIFIED=true` 配对才真的生效 128000。
   - `PA_THINKING`：推理档位，取值 `off`（默认，不发推理参数）、`low`、`high`，主对话与后台蒸馏/压缩/翻译同档。
3. 两个 NapCat 账号使用 OneBot v11 Universal 反向 WebSocket（array 消息格式），默认分别连接到 `ws://127.0.0.1:3011/room/account-a` 与 `ws://127.0.0.1:3011/room/account-b`（Docker bridge 场景可通过 `ROOM_WS_HOST` 绑定私网 IP）。
4. 在仓库根目录运行 `npm run room:doctor` 校验配置，确认无误后运行 `npm run room:qq` 启动服务。

### 房主群内控制指令

仅配置中的 `ownerId` 可触发（支持斜杠命令，或显式 `@bot` 的纯文本确定性短句零 LLM 开销切换，如 `切换到娱乐模式`、`切回主模式`、`开启主动插话`、`切回仅艾特`、`只发文字`、`关闭语音`、`开启语音`、`现在是什么模式？`、`停一下`；长句、讨论或反问句会自动交由正常对话处理）：

- `/room status`：查看模式、风格、投递方式、在线账号数及语音/故障状态
- `/room fun [on|off]`：查看或切换主模式（极简同侪风）与娱乐模式（强人设）
- `/room delivery [text|both]`（快捷别名 `/room text`、`/room voice [on|off]`）：查看或切换纯文字模式与文字+语音模式
- `/room mode mention_only|ambient`：切换仅 `@` 触发或自然参与模式
- `/room stop`：立即中止当前排队与生成任务
- `/room remember <内容>` / `/room forget <关键词>` / `/room memory`：管理作用域长期记忆
- `/room digest [status|now|force]`：查看每日词卡状态，或手动立即/强制生成并推送当日词卡
- `/room qr`：按需触发互助扫码救援

## 项目起源

QQ Voice Room 源自 PA 的 Voice Room 实验，现已独立演进，使用独立的公开人设文件、配置与 SQLite 账本（`room.sqlite`，schema v12；v10 起的新增步骤以 `migrations/NNNN_*.sql` 编号文件落地，含 `room_kv` 原子键值、`room_usage` 按天按模型 token 账本与上下文压缩摘要表）。首次公开快照来自内部 V2 源码基线 `95e3b1e`。

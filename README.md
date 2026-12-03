# QQ Voice Room

一个基于 OneBot v11 的独立 QQ 群聊实验项目：让两个拥有独立公开人设的 AI 角色作为群友共处一室。支持单 `@` / 双 `@` 顺序回复、自然插话、自主联网检索与链接解读、多模态看图与近期图片追问、作用域长期记忆、Fish Audio 语音合成，以及双号互助自愈与移动端扫码门户。

## 核心能力

- **双角色协同与投递策略**：支持 `@` 单个或同时 `@` 两个角色按顺序回复；短聊天保持自然气泡 + 可选 Fish Audio 语音（`deliveryMode: "both"`），长篇分析与深度解读自动打包为 QQ 合并转发卡片（零语音）。
- **自主联网与深度解读**：直接 `@` 请求自主配备 `web_search`（支持 Bocha / Exa / Tavily 自动降级）与 `web_fetch`（支持 GitHub REST API、FxTwitter、Jina Reader 与 HTML 回退，内置 SSRF 防护与预算压缩）。
- **群聊看图与记忆**：默认开启主模型多模态看图（也支持独立 `PA_VISION_MODEL`），图片仅在内存流转、不落盘也不写入 SQLite；支持 10 分钟内的「刚才那张图」追问，以及基于 `room-memory.json` 的房主可控长期记忆。
- **热更新 Skills**：`skills/<name>/SKILL.md` 遵循 Agent Skills 规范，支持按修改时间热重载。
- **双号高可用与扫码自愈**：支持 60s `get_status` 僵尸号探测与主控自动切换、双号私聊互助发登录二维码（`/room qr`）、私有网卡 `ROOM_WS_HOST` 绑定，以及独立的 `qr-portal` 移动端扫码门户（支持 PushPlus / Server酱微信推送）。

## 快速开始（离线演示与全量测试）

需要 **Node.js >= 24.0.0**。Windows PowerShell 如拦截 `npm.ps1`，请改用 `npm.cmd`：

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run build
node dist/scripts/demo.js
node --test dist/tests/voice-room-memory.test.js dist/tests/voice-room-image-context.test.js dist/tests/voice-room-tuning.test.js dist/tests/voice-room-qr-portal.test.js dist/tests/voice-room-request-lifecycle.test.js
```

离线演示会向两个虚构角色发出双 `@` 请求并走完 V2 生命周期队列；模型与消息回执均为本地模拟，无需 API Key、QQ 账号或 TTS。

## QQ 测试群接入参考

1. 复制 `.env.example` 为 `.env`，将 `examples/voice-room/` 复制到 `local/voice-room/`。把 `ROOM_CONFIG` 设为 `local/voice-room/room.example.json`，在 JSON 中填写群号、房主 QQ 号、两个角色各自账号信息及独立 `dataDir`（公开人设路径相对于该 JSON）。
2. 在 `.env` 中配置模型接口（`PA_BASE_URL`、`PA_MODEL`、`PA_API_KEY`）与两组独立的 `ROOM_QQ_*_TOKEN`；可选配置联网搜索密钥（`BOCHA_API_KEY` / `EXA_API_KEY` / `TAVILY_API_KEY`）、独立视觉模型（`PA_VISION_MODEL`）或 Fish Audio（`FISH_*`，并将 `deliveryMode` 改为 `both`）。
3. 两个 NapCat 账号使用 OneBot v11 Universal 反向 WebSocket（array 消息格式），默认分别连接到 `ws://127.0.0.1:3011/room/account-a` 与 `ws://127.0.0.1:3011/room/account-b`（Docker bridge 场景可通过 `ROOM_WS_HOST` 绑定私网 IP）。
4. 在仓库根目录运行 `npm run room:doctor` 校验配置，确认无误后运行 `npm run room:qq` 启动服务。

### 房主群内控制指令

仅配置中的 `ownerId` 可触发：

- `/room status`：查看模式、投递方式、在线账号数及语音/故障状态
- `/room mode mention_only|ambient`：切换仅 `@` 触发或自然参与模式
- `/room stop`：立即中止当前排队与生成任务
- `/room remember <内容>` / `/room forget <关键词>` / `/room memory`：管理作用域长期记忆
- `/room qr`：按需触发互助扫码救援

## 项目起源

QQ Voice Room 源自 PA 的 Voice Room 实验，现已独立演进，使用独立的公开人设文件、配置与 SQLite v9 账本（`room.sqlite`）。首次公开快照来自内部 V2 源码基线 `95e3b1e`。

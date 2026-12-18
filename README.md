# QQBot

修复文字＋语音模式下单段 201～280 字符的回复可能漏发的问题。默认短消息上限与合并转发阈值共用 280 个 Unicode 码点；若自定义单段上限更低，超限的短回复整条只发文字，不改变后续投递模式。

群聊、提问者问答与额外机器人回复在 SQLite 内分别选取，读取最近 500 行以内未被摘要覆盖的记录。新问题默认回看 45 分钟，明确续问可检索近 7 天个人问答，直接引用独立保留。合并窗口与压缩边界上限同步为 80 行。

工具提示按本轮可用能力生成。仅能抓取链接时不要求搜索，无项目工具时只依据已有公开信息，摘要仅在可检索历史时提示检索。

组装提示词时核对已有画像的消息来源，来源缺失或归属不符时跳过该条，保留原始存储。`room-reply-metrics` 记录历史分区行数、机器人正文与画像长度、示范长度、工具调用次数、工具结果估算 token 和回复长度，不写入对话原文。

主模式调用网页搜索或抓取后，在预算允许时临时提醒模型回到原问，普通短问以两三句、约百字为参考；复杂问题、多问和明确的深入要求不受该建议限制，保留关键条件与例外。提示不写入历史，不增加独立模型调用。

离线回复审阅独立检查正文完整性、信息取舍、可读性与归纳能力。英文词项和段落长度只作诊断，不自动评判回答好坏。

构建后运行 `node dist/scripts/reply-audit.js <answers.jsonl>`，每行提供 `index`（从 0 开始的整数题号）、`version` 和 `answer`。输出不含原答。相同题号与版本只允许一条记录，多次采样请区分版本标签。

人工复核时可附加 `review`。空答或确认正文残缺（`complete: false`）记为未完成、总分 0，单列失败率。完整回答逐项打 0–10 分，未审不计分。示例：

```json
{"index":0,"version":"sample","answer":"示例正文","review":{"complete":true,"scores":{"accuracy":8,"intent":8,"selection":8,"depth":8,"usability":8,"readability":8,"synthesis":null,"tone":8}}}
```

准确性 25%，意图与主次各 15%，深度、可用性、可读性、归纳各 10%，自然度 5%。核对首个直接回答的位置、必要术语是否说清、每段是否围绕同一主线、结尾能否指导选择和行动。短答无需总结时 `synthesis` 填 `null`，其余权重按比例折算。末段新增英文词项只提示检查是否突然引入无关内容。

群聊回答先回应当前问题，用场景解释必要术语，复杂分析收拢为判断或行动建议。查证时核对版本与适用条件，证据够用即停。画像不扩展话题，不代维护者承诺。 有项目工具时，机器人自述只以实时快照和运行态概览为依据，历史自述不能覆盖。

工具预算或时间触发收尾时，先清洗最终回复中的工具原文和内部提示，再按投递限制切段。诊断记录收尾标记、原始字符数和段落数、输出段数及长度，不保存正文。

夜间表达学习按角色在北京时间 03 点运行，每天最多尝试一次，从过去 24 小时最近 500 条消息中选取同题接话或群主纠正。短答、拆解、深入示例分别限 300、800、1800 字，主模式直接回答以各类最新一例为基础，按剩余预算补充不同场景，最多 6 例。审核后保留最多 5 条跨场景思考习惯，近期关注与观点只在主题匹配时引用，同主题更新替换，7～21 天过期。群主在群里发 `/room dream <角色名或ID> <操作>`，指令本身群内可见，审核反馈只私发群主。`style 通俗|精简|归纳|深入|默认` 立即设置或重置该角色的默认表达偏好，支持快照回退。群主也可单独 @ 一个角色说“以后回答通俗一点”等明确偏好，不接受引用和图片作为授权。`correct <内容>` 提交待审核纠正，`status` 查看待审差异，`accept` 认可，`reject` 丢弃，`versions` 列出最近 8 个快照，`diff <版本号>` 对比，`rollback [版本号]` 恢复，`clear` 清空。待审期间暂停新学习。

主模式按提问意图选择详略。概念解释、比较、写作、排错和复合提问共用主模式规则，不按关键词强制限制篇幅。近期群聊、提问者问答和最多两条额外机器人回复分开呈现，同一角色同一问题的语音副本去重。自动画像只接受成员本人发言作为新增和更新依据，非置顶的分类画像除偏好外按相关性或回顾需求选取。

基于 OneBot v11 的 QQ 群多角色 LLM 对话服务。

QQBot 通过两个独立的 QQ 账号接入同一个群聊，每个账号使用各自的公开人设，由同一运行时统一调度回复、主动参与、工具调用与语音投递。

## 特性

- **多角色调度**：支持单 `@` 或同时 `@` 两个角色按顺序回复，以及可选的主动参与模式；角色口吻相互隔离，并防抢话、防重复投递。
- **工具调用**：联网检索（Exa → Tavily → Bocha 多源降级）、网页抓取（GitHub、X 与通用网页，内置 SSRF 防护）、本群历史检索、项目自述查询。
- **多模态输入**：支持图片理解与短时追问；图片仅在内存中处理，不落盘、不入库。
- **分层记忆**：近期群聊窗口与滚动摘要、本群历史检索、成员画像增量蒸馏；每条记忆可追溯来源聊天记录，删除为软删除。
- **投递策略**：短消息以文本发送，可附 Fish Audio 语音；长篇内容自动转为合并转发消息。
- **风格模式**：默认使用简洁稳定的主模式，可切换为完整人设的娱乐模式；同一回合形态下 System Prompt 字节稳定，便于命中前缀缓存。
- **可用性**：双账号健康探测与主控切换、账号互助扫码恢复、移动端扫码门户、主备模型自动回退。
- **隐私边界**：对外模型请求、网页抓取结果与群内输出统一经过脱敏校验。
- **每日技术词卡**（可选）：按领域轮换生成图文卡片，定时推送到群。

## 架构

```mermaid
flowchart LR
  QQ["QQ 群"] <--> A["NapCat 账号 A"]
  QQ <--> B["NapCat 账号 B"]
  A <-- "反向 WebSocket" --> S["接入层 qq-server"]
  B <-- "反向 WebSocket" --> S
  S --> R["运行时：队列 / 参与策略 / 投递策略"]
  R --> M["LLM 与工具调用"]
  M --> T["检索 / 抓取 / 历史 / 项目信息"]
  R --> F["Fish Audio TTS"]
  R <--> D[("SQLite：队列、投递账本、记忆、用量")]
```

## 环境要求

- Node.js >= 24.0.0
- 两个 NapCat 实例（OneBot v11，Universal 反向 WebSocket，array 消息格式）
- OpenAI 兼容的模型接口

## 快速开始

离线演示不需要 API Key、QQ 账号或 TTS，模型与消息回执均为本地模拟：

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run demo
```

> Windows PowerShell 如果拦截 `npm.ps1`，请改用 `npm.cmd`。

## 部署

1. **准备配置**：复制 `.env.example` 为 `.env`，将 `examples/voice-room/` 复制到 `local/voice-room/`，并把 `ROOM_CONFIG` 指向其中的 `room.example.json`。在 JSON 中填写群号、房主 QQ 号、两个角色的账号信息与各自的 `dataDir`（人设路径相对于该 JSON 文件）。
2. **配置模型与密钥**：在 `.env` 中填写模型接口与两组 OneBot Token，按需启用检索、视觉、语音与词卡，详见下方[配置](#配置)。
3. **接入 NapCat**：两个账号分别连接 `ws://127.0.0.1:3011/room/account-a` 与 `ws://127.0.0.1:3011/room/account-b`。Docker bridge 网络下可通过 `ROOM_WS_HOST` 绑定私网地址。
4. **校验并启动**：

   ```powershell
   npm run room:doctor   # 校验配置
   npm run room:qq       # 启动服务
   ```

## 配置

| 变量 | 说明 |
|---|---|
| `ROOM_CONFIG` | 房间配置 JSON 的路径 |
| `PA_BASE_URL` / `PA_MODEL` / `PA_API_KEY` | 主模型接口（必填） |
| `PA_FALLBACK_BASE_URL` / `PA_FALLBACK_MODEL` / `PA_FALLBACK_API_KEY` | 备用模型路线，主路线异常时自动切换；三项需同时填写 |
| `PA_CONTEXT_WINDOW` / `PA_CONTEXT_WINDOW_VERIFIED` | 模型上下文窗口，默认 32768。必须与 `PA_CONTEXT_WINDOW_VERIFIED=true` 一起设置才生效，否则会被截断到 65536；超过 262144 且未声明时启动报错 |
| `PA_THINKING` | 推理档位：`off`（默认）/ `low` / `high`，主对话与后台任务共用 |
| `ROOM_QQ_A_TOKEN` / `ROOM_QQ_B_TOKEN` | 两个账号的 OneBot 访问令牌（必填） |
| `ROOM_WS_HOST` | WebSocket 监听地址，默认 `127.0.0.1` |
| `EXA_API_KEY` / `TAVILY_API_KEY` / `BOCHA_API_KEY` | 联网检索源，按 Exa → Tavily → Bocha 顺序降级 |
| `JINA_API_KEY` / `GITHUB_TOKEN` | 网页抓取与 GitHub API 的可选凭据 |
| `PA_MODEL_SUPPORTS_VISION` / `PA_VISION_*` | 看图能力：默认使用主模型，也可单独指定视觉模型 |
| `FISH_API_KEY` / `FISH_MODEL` / `FISH_REFERENCE_ID_A` / `FISH_REFERENCE_ID_B` | Fish Audio 语音；启用时需将房间配置的 `deliveryMode` 设为 `both` |
| `DIGEST_*` | 每日技术词卡，详见 `.env.example` |
| `QR_PORTAL_*` / `PUSHPLUS_TOKEN` / `SERVERCHAN_KEY` | 扫码门户与微信推送 |

## 群主指令

仅房间配置中的 `ownerId` 可以使用。除斜杠命令外，也可以 `@` 机器人发送确定性短句（如「切换到娱乐模式」「关闭语音」「停一下」），不消耗模型调用；长句、讨论或反问会按正常对话处理。

| 指令 | 作用 |
|---|---|
| `/room status` | 查看模式、投递方式、在线账号与语音状态 |
| `/room fun [on\|off]` | 切换主模式与娱乐模式 |
| `/room delivery [text\|both]` | 切换纯文字或文字加语音；别名 `/room text`、`/room voice [on\|off]` |
| `/room mode mention_only\|ambient` | 切换仅 `@` 触发或主动参与 |
| `/room stop` | 中止当前排队与生成任务 |
| `/room remember <内容>` / `/room forget <关键词>` / `/room memory` | 管理长期记忆 |
| `/room digest [status\|now\|force]` | 查看或手动触发每日词卡 |
| `/room qr` | 触发账号互助扫码恢复 |

## 开发

```powershell
npm run typecheck        # 类型检查
npm run ci:hygiene       # 仓库卫生检查
npm run test:ci-scripts  # CI 脚本测试
npm test                 # 构建并运行全部测试
npm run digest:preview   # 本地预览每日词卡
```

GitHub Actions（Product CI）会在推送到 `main` 和提交 PR 时运行上述检查与离线演示。

数据存储在单文件 SQLite（WAL 模式）中，schema 变更以 `migrations/NNNN_*.sql` 编号文件的形式在迁移事务内应用。

## 项目来源

本项目源自 PA 的 Voice Room 实验，现已独立演进，原名 `qq-voice-room`。

## 许可证

待定。

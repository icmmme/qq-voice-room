# VoiceRoom 更新日志

## 2026-12-17
- 每日词卡不再写入长期记忆：词卡是外置每日任务，已有 `digest-history.json` 记录历史，此前每次发送成功都会往群记忆池写一条 7 天 TTL 的条目（最多 7 条），而群记忆注入只取 3 条，会把房主 `/room remember` 手动约定的群共识挤掉。移除后 `digest-scheduler.ts` 不再依赖 `RoomMemoryStore`，`memory.ts` 的词卡门控（零命中不选）一并删除，群记忆按「命中优先 → 置顶 → 时间」取前几条。
- 脱敏规则统一到一处：`privacy.ts` 不再自带 PII 正则，其身份证、银行卡（Luhn 校验）、街道地址与手机号规则迁入 `redaction.ts`，`sanitizeForModel()` / `containsPii()` 改为委托 `desensitizeText()` / `looksPrivate()`。`privacy.ts` 只保留它独有的已知值保护（含 base64/hex/URL 编码变体）、system prompt 复述检测与注入意图识别。`desensitize.ts` 新增 `maskPrivateByKind()` 接线，结构化标识符按类别打标签（`[身份证]`/`[银行卡]`/`[地址]`），不再被当成普通数字串。
- 修正数字串误判：裸 `digit_run` 无法区分手机号与 SVG 坐标列表（`138 0013 8000` 与 `120 80 160` 位数相近），新增专门的 `phone` 规则承接手机号，`digit_run` 只处理无分隔符的裸数字串；身份证/银行卡分隔符收紧为最多一个，避免逗号加空格的坐标被当成 18 位证件号。
- 模型入口隐私边界改为只守本运行时的值：配置中的密钥、内部路径、群号与角色 QQ 号仍然 fail-closed 硬拒绝（`sanitizeKnownValues` + `redactOutbound`），而群友自己说出的手机号、QQ 号、微信号、邮箱不再让整轮对话被丢弃——陌生人的 PII 改由内容离开本运行时的出口（`sanitizeWebText`、`desensitize.ts`）遮蔽。此前 `permitsText` 把两类混为一谈，导致群友随口说一个号码就丢一整轮回答。
- `progress-watch` 接入 `model.ts`：每轮模型调用改用双阈值无进展看门狗（首次输出 45s、输出间隔 20s）取代单纯的 90s 整体超时，停滞的 attempt 会被 abort 并走备用路线回退；工具执行期间计时器已 `stop()`，一次长工具调用不再误杀整轮。新增 `isProviderProgressChunk()` 适配 provider 原始 chunk（`{choices:[{delta}]}`）与 agent 层事件形状的差异。
- 脱敏补齐为参考实现的三层结构：`redaction.ts`（规则层，新增 `ACCOUNT_HINT` 与 `cueAttachedAt` 供上层判断「账号线索是否紧贴数字」）、`output-filter.ts`（形状层：内部路径、`sk-/ghp-/xox-` 类凭证、bot token、邮箱，含 `example` 豁免）、`desensitize.ts`（输出格式层：链接优先切分且链接内数字保留、仅遮蔽 token/secret/phone/qq 等参数值；语义化标签 `[手机号]`/`QQ[QQ号]`/`[数字]`；版本号、端口、`第N号`、年份区间、点分日期白名单，但账号线索后的数字不豁免）。两层各自导出局限声明常量。**三模块均为独立新增，`PrivacyGuard` 尚未接入。**
- 新增 `redaction.ts` 内容脱敏模块（纯函数、零依赖）：识别手机号/QQ/微信号/`wxid`/邮箱/变形邮箱（`name at host dot com`、`艾特…点com`）与分隔符穿插、中文数字书写的号码；日期（`2026-10-27`、`10月27日`、`2026-2027` 学年、`20261027`）与版本号（`QQ 9.0.8`）豁免，但账号线索后的数字不豁免；`maskPrivateDetailed()` 额外返回命中类别。注意输出为 NFKC 归一化后的文本，需保留原文的调用方应改用 `looksPrivate()` 拦截。**尚未接入 `PrivacyGuard`，当前为独立模块。**
- 新增 `user-notice.ts` 用户可见通知白名单：所有可能进群的失败提示改为从封闭的 host code 常量表取值，任何不在表内的 reason（含模型输出、异常 message、路径、密钥）一律回落到固定文案，不再拼接原文；修复 `/room digest` 失败时把 `DigestGenerationError` 的原始 message（可含模型输出的词条名）直接发进群的泄漏路径。
- 新增 `progress-watch.ts` 双阈值无进展看门狗：首次输出用较长的宽限（推理模型可静默思考），之后每次输出之间用较短宽限，工具执行期间计时器解除，整轮超时不再因一次长工具调用而误杀；`progressLimits()` 保证首次宽限不会吃掉留给备用模型的时间。
- 长期记忆条目长度拆成「读取上限 300 字 / 写入上限 120 字」：新写入与更新一律受 120 字约束（蒸馏提示词本就要求「一句话」，原先 300 字硬上限与提示词脱节，单条中文条目即可吃光整个画像注入预算），而 `reload()` 仍按 300 字宽容读取，存量长条目不会被静默丢弃，只能靠蒸馏的 update/expire 自然变短。
- 修复注入预算填充会跳过最相关条目的问题：候选已按相关度排序，原先某条超预算时是 `continue` 去试后面更短的无关条目，导致「最相关的没注入、无关的反而注入」；现改为 `break` 终止填充。
- 群记忆注入预算由 240 提到 540 token：群事实行无日期后缀，按写入上限 120 字计算，240 时一条最长的都装不下（标题 51 + 行 241 > 240），整块会静默消失；540 可容纳两条最长条目。
- 提示词装配改为结构化人设：新增 `persona-sections.ts`，把主模式/娱乐模式规则、工具契约与主动插话格式拆成带稳定 id 的 section，按「本轮提供的工具 / 当前风格模式 / 是否主动插话」三重门控渲染；同一回合形态下 System Prompt 字节级稳定以命中 provider 前缀缓存，且不再用正则从拼好的字符串里反解人设、记忆与图片说明（`RoomPrompt.parts` 直接携带结构化片段，旧审计串仅作兼容回退）。
- 近期群聊窗口新增省略可见标记：选择器把「已读出但未选入」的条数写进审计 payload 的 `omittedHistory`（预算无条件预留 `ROOM_HISTORY_OMISSION_RESERVE_TOKENS`），渲染层在【近期群聊】开头补一行 `[更早的 N 条因长度或时间隔断未带入]`，运行期二次裁剪同步累加该计数，模型不再把窗口缺口误读成「没人说过」。
- `room.sqlite` 启用 WAL 日志模式与 `synchronous=NORMAL`、64MB 页缓存、内存临时表：诊断脚本与扫码门户可在运行态写入期间并发只读，不再与写入互相阻塞；`close()` 先做 `wal_checkpoint(TRUNCATE)`，干净停止后不残留 `-wal`/`-shm` 伴生文件，现有「停进程再拷贝 SQLite」的运维流程不变。
- 新增 `migrations/NNNN_*.sql` 迁移机制：schema v10 起的新步骤一律以编号 SQL 文件落地，按版本顺序在既有迁移事务内应用并记入 `room_migrations` 账本；每个文件必须自带匹配的 `PRAGMA user_version`，否则迁移整体回滚。v1–v9 的历史 TS 迁移保持原样。
- schema v10 新增 `room_kv` 命名空间键值表与四个原子操作（`kvGet` / `kvSet` / `kvSetIfAbsent` / `kvCompareAndSet` / `kvDeleteIf`），为「先占位再动作、失败即回滚」的告警冷却、每日锁与游标提供数据库级 compare-and-set，不再依赖进程内状态。
- schema v11 新增 `room_usage` 按天按模型 token 账本：每轮模型调用完成后经 `onUsage` 上报 provider 实际回传的 `input` / `output` / `cacheRead` / `cacheWrite` / `reasoning`，按「本轮真正作答的路线」记账（主备切换不串账），可用 `modelUsageSince()` 查询；记账失败只丢一条统计，绝不影响该轮投递。

## 2026-12-16
- 在常驻【运行态概览】、`project_info` 与 `overview.md` 中钉死唯一开源仓库 `github.com/icmmme/qq-voice-room`，并在提示词硬规则中明确禁止照抄【近期群聊】窗口里的历史旧自述或混入任何第三方项目名称。
- 修复自我架构认知与外部项目记忆污染：后台长期记忆蒸馏收口为仅提取群友个人画像（禁止自动写入 `room` 记忆及第三方开源项目）；升级 `project_info(summary)` 返回完整架构 `overview.md`、将内部 `group/*` 路由组名格式化为公开描述，并在 Prompt 中强化【运行态概览】与 `project_info` 作为自身架构的唯一真相源。

## 2026-12-15
- 新增群主运行时投递模式切换（`/room delivery [text|both]`、`/room text`、`/room voice [on|off]` 以及 `@bot 只发文字 / 关闭语音 / 开启语音`），可在群内直接开关纯文字模式并实时反映在 `/room status` 与运行状态中。
- 新增可选模型主备路由（`PA_FALLBACK_BASE_URL` / `PA_FALLBACK_MODEL` / `PA_FALLBACK_API_KEY`），当主路线（如本地 Magpie 网关 `group/voice-room`）请求异常或超时返回错误时，对话生成、语音翻译与记忆蒸馏均自动无缝切换至备用模型路线（如官方 DeepSeek API）。
- 新增群主 `@bot` 确定性自然语言模式切换（如 `@朝雾凛 切换到娱乐模式`、`切回主模式`、`开启主动插话`、`切回仅艾特`、`现在是什么模式？`、`停一下`），零 LLM 开销且自带长句/讨论/疑问防护，同时完全兼容 `/room ...` 斜杠指令并统一通过 `runtime` 与 `qq-server` 下发状态回执。
- 上线「主模式（极简同侪风）+ 显式娱乐模式（`/room fun on|off`）」架构：主模式采用字节级稳定的统一 System Prompt 与按本轮 `offeredTools` 动态渲染的单一工具契约，工具调度轮关闭 Thinking、仅主模式非纯寒暄终轮开启 Thinking；开启 `/room fun on` 后恢复完整二次元人设与轻快吐槽风格，默认关闭 Thinking。
- 升级用户画像独立召回与高注意力位注入：将「关于当前提问者」长期画像与群记忆/每日词卡彻底分池，冷启动 0 关键词命中也可稳定带上最新个人画像，并放在紧贴当前消息之前。
- 长期记忆蒸馏器支持基于已有画像的增量 `updates` 合并与 `expires` 过期清理；L1 历史窗口自动过滤重复日语语音翻译行。
- 调整联网搜索默认优先级为 `Exa -> Tavily -> Bocha`（配合 5s 超时与 1.5s 对冲竞速），并重写日常聊天引导词提升主动搜索与消歧能力。

## 2026-12-13
- 修复多轮工具调用收尾时偶发的 `<｜DSML｜calls>` 原始标记泄漏问题：强化终轮提示、自动剥离夹杂标记、纯标记泄漏原地触发 1 次纠偏重答，并在解析层硬拦截杜绝错发或 TTS 朗读。

## 2026-12-07
- 优化联网检索延迟：工具调度轮强制关闭 Thinking（仅终轮组织深度回复恢复 Thinking），搜索源收紧至 5s 超时并在 1.5s 未返回时对冲竞速第二源，新增脱敏结果内存 LRU 缓存（搜索 4 分钟、网页抓取 15 分钟），并收紧保守深研分档与单轮最大工具调用轮次（5 轮 -> 3 轮）。
- 新增项目自知能力（常驻极简运行态概览＋按需只读工具 `project_info`），支持在对话里实时回答项目架构设计、最新更新日志和当前模型配置。
- 每日技术词卡全面升级为浅暖白社论风 1560px 双卡长图与原生 SVG 示意图，接入 Antigravity 定时生成与发布前视觉验图闭环，并保留服务端 DeepSeek 定时兜底。
- 词卡渲染与校验加固：将 Satori+Resvg 渲染隔离进子进程并放宽服务内存上限；修复标准 SVG `xmlns` 命名空间被误拒，以及多边形/路径坐标误触发隐私正则的拦截问题。

## 2026-12-06
- 上线双账号互助扫码救援与假在线探活恢复机制，断线时可自动向主人私聊发送救援二维码并支持指令重连。
- 新增近期群聊图片上下文缓存回忆、跨天长期记忆自动蒸馏与主人记忆管理指令。
- 优化深度回复与日常聊天的分流策略：短聊保持文字＋语音气泡节奏，长文与链接深挖自动打包为合并转发卡片。

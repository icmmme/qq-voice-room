# 上海 Ubuntu 24.04 一体化部署与本地同步指南

这套配置把两只 **Docker 版 NapCat**（物理隔离 MMKV，纯上海直连腾讯 QQ）、轻量 **sing-box REALITY 客户端**（只给 VoiceRoom 走海外 API，不碰博客和 QQ）以及 **VoiceRoom 守护进程** 全部托管到上海机，同时通过本地打包上传让服务器零编译开销。

---

## 日常开发同步有多快？（不用折腾）

以后在本地改完代码想推到上海机，**只要跑一条命令**：

- **改了代码（TS 源码 / 测试完上线）**：先在本地执行 `ci:hygiene`、`typecheck` 与全量 `npm test`，再打包上传至 `/opt/voiceroom/releases/<时间-sha>` 并原子切换 `/opt/voiceroom/app` 软链（首次运行会自动迁移旧目录），重启后校验进程 PID 连续稳定，失败则**自动回滚至上一版本**（默认保留最近 5 个版本，且两只 NapCat 容器不断线）：
  ```powershell
  .\deploy\linux\deploy-shanghai.ps1 -SshHost root@你的上海机IP
  ```
- **应急跳过测试直接发布**：
  ```powershell
  .\deploy\linux\deploy-shanghai.ps1 -SshHost root@你的上海机IP -SkipTests
  ```
- **手动一键回滚到上一版本（或指定版本名）**：
  ```powershell
  .\deploy\linux\deploy-shanghai.ps1 -SshHost root@你的上海机IP -Rollback
  ```
- **只改了回复词 / `skills/*/SKILL.md`**：**1 秒热重载**，直接同步到当前激活版本的 `skills/`，连 VoiceRoom 进程都不需要重启：
  ```powershell
  .\deploy\linux\deploy-shanghai.ps1 -SshHost root@你的上海机IP -SkillsOnly
  ```

---

## 首次部署 4 步清单

### 1. 服务器安装 Docker Engine 与 sing-box
```bash
# 安装 Docker（Ubuntu 24.04）
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker

# 安装 sing-box 客户端（若尚未安装）
curl -fsSL https://sing-box.app/gpg.key -o /etc/apt/keyrings/sagernet.asc
chmod a+r /etc/apt/keyrings/sagernet.asc
echo "deb [signed-by=/etc/apt/keyrings/sagernet.asc] https://deb.sagernet.org/ * * main" > /etc/apt/sources.list.d/sagernet.list
apt-get update && apt-get install -y sing-box
```

### 2. 配置专属 `sing-box` 本地代理（只服务 VoiceRoom）
1. 将 `sing-box-voiceroom.json.example` 拷贝为服务器上的 `/etc/sing-box/voiceroom.json`，填入你的流量机 `<VPS_IP>`、`<UUID>`、`<REALITY_SNI>`、`<REALITY_PUBLIC_KEY>`、`<REALITY_SHORT_ID>`。
2. 安装并启动服务：
   ```bash
   cp sing-box-voiceroom.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now sing-box-voiceroom.service
   # 测试是否能通过节点访问海外 API
   curl -I -x http://127.0.0.1:7890 https://api.github.com/zen
   ```

### 3. 启动 2 个物理隔离的 NapCat 容器
1. 创建目录 `/opt/napcat`，放入 `docker-compose.napcat.yml`（先替换两个 `WEBUI_TOKEN` 占位符）。
2. 先确保本机 Windows 的 NapCat Desktop 已关闭，再在服务器启动容器并查看日志扫码：
   ```bash
   cd /opt/napcat
   docker compose -f docker-compose.napcat.yml up -d
   docker logs -f napcat-bot-a   # 扫完码 Ctrl+C
   docker logs -f napcat-bot-b   # 扫完码 Ctrl+C
   ```
3. 登录进各自 WebUI（建议用 SSH 端口转发 `ssh -L 6099:127.0.0.1:6099 -L 6100:127.0.0.1:6100 root@上海IP` 本地安全访问，不在云安全组暴露 6099/6100），配置 OneBot11 反向 WebSocket 客户端指向 `ws://127.0.0.1:3011/room/account-a` 与 `ws://127.0.0.1:3011/room/account-b`。

### 4. 上传私有配置、数据并启动 VoiceRoom
1. 服务器准备目录 `/etc/voiceroom` 与 `/var/lib/voiceroom/data`，把本地私有文件上传过去（**注意停掉本地 Windows VoiceRoom 进程后再拷贝最新 SQLite**）：
   - `room.env` / `fish.env` → `/etc/voiceroom/`（权限设 `chmod 600`）
   - 两份公开人设文件、`/etc/voiceroom/room.lifecycle.json`（将其中的 Windows 路径改成 `/var/lib/voiceroom/data` 与 `/etc/voiceroom/...`）
   - `room.sqlite`（及如有 `room-memory.json`）→ `/var/lib/voiceroom/data/`
2. 在本地运行一次同步脚本推送程序包：
   ```powershell
   .\deploy\linux\deploy-shanghai.ps1 -SshHost root@你的上海机IP
   ```
3. 安装并启用 systemd 服务（首次执行一次）：
   ```bash
   cp voiceroom.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now voiceroom.service
   journalctl -u voiceroom.service -f
   ```

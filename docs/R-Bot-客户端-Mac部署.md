# R-Bot 客户端部署文档（Mac 版 · 供 agent 执行）

> 目的：在一台 **24h 常开的 Mac** 上部署 R-Bot 客户端，用于自动盯 Oracle Cloud（ap-singapore-1）的
> `VM.Standard.A1.Flex` 库存并自动建实例。抢到手后在 A1.Flex 实例上部署小六记转发服务
> （`docs/oracle-sync-service/index.js`，见《Oracle-部署清单.md》），实现双手机 24h 实时云同步。
>
> 本文档写的是「agent 在 Mac 上执行」的操作序列。**执行者 = 该 Mac 上的 Claude Code agent**。
> 敏感值（OCI 凭据、Telegram token、client token）不写进本文档，由用户在 macOS 终端交互填入。

---

## 0. 前置条件（执行前必须满足）

- [ ] Mac 能 `curl` 访问 GitHub 与 OCI/Telegram（出网通）
- [ ] 用户已备齐以下「需交互填入」的 4 项（**不写进文档，agent 执行时问用户要**）：
  1. **OCI OCID**（`oc1.users....`）
  2. **API 密钥指纹 + passphrase**，或 **API 私钥 .pem 文件**（在 macOS 终端下载，别拷进 git）
  3. **region = `ap-singapore-1`**（确认）
  4. **Telegram**：`@radiance_helper_bot` 发 `/bindclient` 拿到的 **client token** + 接收通知的 **Telegram 手机号**
- [ ] 抢机成功后要用到的 **SSH 公钥**：用户本机 `bill-analyzer/SSH密钥/ssh-key-2026-10-09.key`
      对应的**公钥**（agent 需从该 .key 推出公钥，或请用户提供公钥文本）

> 架构判断：本 Mac 可能是 Apple Silicon（arm64）或 Intel（x86_64）。
> agent 执行第 1 步前先跑 `uname -m`：
> - `arm64` / `aarch64` → 用 **aarch** 包
> - `x86_64` / `amd64` → 用 **x86** 包

---

## 1. 安装 R-Bot 客户端（macOS）

以下命令在 **macOS 终端**执行。`rbot` 目录建在 `$HOME` 下。

```bash
set -e
# 1) 选架构与下载包
ARCH=$(uname -m)          # arm64 | x86_64
case "$ARCH" in
  arm64|aarch64) PKG="gz_client_bot_mac_aarch.tar.gz" ;;
  x86_64|amd64)  PKG="gz_client_bot_x86.tar.gz" ;;
  *) echo "未知架构: $ARCH"; exit 1 ;;
esac

mkdir -p "$HOME/rbot" && cd "$HOME/rbot"
curl -L -o rbot.tar.gz \
  "https://github.com/semicons/java_oci_manage/releases/download/v10.7.2/$PKG"
tar xzf rbot.tar.gz

# 2) 拉启停脚本
curl -L -o sh_client_bot.sh \
  "https://github.com/semicons/java_oci_manage/releases/download/v10.7.2/sh_client_bot.sh"
chmod +x r_client sh_client_bot.sh
ls -lh
# 期望看到： r_client（可执行）、client_config（配置模板）、sh_client_bot.sh
```

> 若 macOS 提示 `r_client` 有「未验证开发者」门禁：
> ```bash
> xattr -d com.apple.quarantine r_client 2>/dev/null || true
> # 或在 系统设置 → 隐私与安全性 里点「仍要打开」
> ```

---

## 2. 配置 `client_config`（交互，含敏感项）

```bash
cd "$HOME/rbot"
cp client_config client_config.bak     # 先备份
nano client_config
```

按 R-Bot `client_config` 的结构填（**各字段名以模板实际为准，agent 读模板后逐项对齐**）。核心两段：

```
# Telegram：bot token 是 @radiance_helper_bot 给的；client token 是 /bindclient 返回的
telegram=bot:<BOT_TOKEN>;client:<CLIENT_TOKEN>

# OCI：region 固定 ap-singapore-1
oci=begin
  user=<OCI_OCID>
  fingerprint=<API_KEY_FINGERPRINT>
  pass=<API_KEY_PASSPHRASE 或 .pem 绝对路径>
  region=ap-singapore-1
oci=end
```

**推荐：pass 指向 .pem 文件路径，不把密钥明文落配置。** 让用户先把 pem 存到 `~/.oci/`：

```bash
mkdir -p "$HOME/.oci"
# 用户在 macOS 终端把下载的 pem 放到 ~/.oci/oci-key.pem（勿放项目目录/git）
chmod 600 "$HOME/.oci/oci-key.pem"
# 然后 client_config 的 pass= 填： ~/.oci/oci-key.pem
```

> ⚠️ **安全**：`client_config`、`client_config.key`、`~/.oci/oci-key.pem` 三个文件
> 含凭据，**不得 `git add`、不得拷进项目目录、不得打印内容**。agent 只做文件存在性与权限检查，不 cat 密钥。

---

## 3. 启动 + 验证

```bash
cd "$HOME/rbot"
bash sh_client_bot.sh start
sleep 3
bash sh_client_bot.sh status
# 观察监听端口（默认 9527），确认进程存活
```

- Web 客户端：浏览器开 `http://<Mac 局域网 IP>:9527`（Mac 在 `ifconfig`/`ipconfig getifaddr en0` 看 IP）
  —— 需 Mac 处于能被你访问的网络；纯抢机其实只靠后台轮询，Web 界面是运维入口。
- 在 Web 端配置「**实例管理 → 创建实例**」：
  - 形状 `VM.Standard.A1.Flex`，先 **1 核 / 2 GB**（提高成功率）
  - AD = **AD-1**
  - 公钥 = `ssh-key-2026-10-09.key` 对应公钥
  - 保存后 R-Bot 自动盯库存，A1 有容量即自动建，结果推 Telegram

---

## 4. 持久化（开机自启，Mac 重启后自动拉起 R-Bot）

`sh_client_bot.sh` 支持 systemd；macOS 无 systemd，用 **launchd** 做自启。
agent 生成 `~/Library/LaunchAgents/com.rbot.client.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.rbot.client</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>HOME/rbot/sh_client_bot.sh</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
</dict></plist>
```

> `HOME` 占位符替换成真实路径（`$HOME/rbot/...`）。加载：
> ```bash
> plutil -lint ~/Library/LaunchAgents/com.rbot.client.plist   # 校验
> launchctl load ~/Library/LaunchAgents/com.rbot.client.plist
> launchctl list | grep rbot
> ```

---

## 5. 抢到手后（A1.Flex Running + 拿到公网 IP）

R-Bot Telegram 通知「已建成功」后，agent 回到**本项目**走部署：

1. 把 A1.Flex 公网 IP 记下来（不入 git）。
2. 按 `docs/Oracle-部署清单.md` 第 2–4 节，scp `docs/oracle-sync-service/` 到 VM，
   装 Node、写 `.env`（`chmod 600`）、systemd 注册、`/login` 自测。
3. 已在本仓库修好的转发服务 3 处 bug（`since` 时间戳、`handleLogin` 双 close、OracleJSDate 序列化）
   随 `docs/oracle-sync-service/index.js` 一并 scp 上去，无需再改。
4. 手机侧：设置页「云同步」卡片填 `http://<A1公网IP>:8080`，各手机填自己手机号 + 自定密码。

> A1.Flex 是 Always Free，**被 OCI 回收后 R-Bot 会按配置自动重抢**——这正是本方案要 24h 客户端机的原因。
> 抢机期间 A1 短暂被回收时，两台手机同步会中断（手机侧「本地优先 + 断网静默」，不会报错，仅延迟），
> 重建成后自动补同步。

---

## 6. agent 执行检查清单（逐条打勾）

- [ ] `uname -m` 判定架构，选对包
- [ ] `r_client` / `sh_client_bot.sh` / `client_config` 三件齐全
- [ ] `client_config` 已填 `telegram=` / `oci=` 段，`pass=` 指向 `~/.oci/oci-key.pem`
- [ ] `~/.oci/oci-key.pem` 存在且权限 600；`client_config`/`.key` 未入 git
- [ ] `bash sh_client_bot.sh start` 成功，`status` 显示存活，端口 9527 在监听
- [ ] Web 端已配好 A1.Flex 抢机参数（AD-1 / 公钥）
- [ ] launchd plist 已加载（重启自启）
- [ ] Telegram 收得到通知（可用 `/bindclient` 回显验证）

---

## 附：踩坑备忘（来自 Windows 侧已验证）

- 最新 release = **v10.7.2**；mac 包分 aarch（Apple Silicon）与 x86（Intel）。
- `r_client` 是**自带守护**的二进制，`sh_client_bot.sh` 只是启停/升级/日志管理壳。
- macOS 首次运行第三方二进制可能有 quarantine 门禁，`xattr -d com.apple.quarantine` 处理。
- 敏感值一律「用户终端交互填」，agent 不碰密钥内容。

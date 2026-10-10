# 小六记 · Oracle Always Free 部署清单（双手机分人共账）

> 目标：在 Oracle Always Free（永久 0 元）上跑通"两台手机各登各手机号、远程共账"。
> 架构：Autonomous DB（Postgres，免费 20GB）存 7 张表 + 一台 VM 微实例跑极简转发服务（Node）+ 手机侧 `src/lib/sync/` 走 HTTP。
> 手机侧改动已就位（`sync.ts` / `stores/sync.ts` / 设置页"云同步"卡片），本清单只覆盖"服务器侧"。

---

## 准备（注册后已拿到）

- [ ] Oracle 库连接信息（在控制台「连接」页复制，形如 `xxx.ap-singapore-1.oracle.com:1521/xiaoliuji`）：
  - `ORACLE_HOST`（host 段）
  - `ORACLE_PORT`（一般 1521）
  - `ORACLE_SERVICE_NAME`（末尾段，如 `xiaoliuji` 或 `xiaoliuji_high`）
  - `ORACLE_USER` / `ORACLE_PASSWORD`（密码自留，勿入库）
- [ ] VM 微实例公网 IP + SSH 用户名（`ubuntu`）+ 私钥文件
- [ ] VM 安全列表：放通 **8080（TCP，0.0.0.0/0）** 和 **22（TCP，你的电脑 IP）**

---

## 1. 建库 + 建表

VM 上或任意能连库的机器执行（用 SQL*Plus / sqlcl / Oracle SQL Workshop）：

```bash
# 方式 A：Oracle 控制台「数据库 → 工具配置 → SQL」直接粘 SQL 执行（最省事）
# 方式 B：sqlcl 命令行（先 apt 装 sqlcl 或用云 Shell）
#   sql> connect 你的用户/密码@ORACLE_HOST:ORACLE_PORT/ORACLE_SERVICE_NAME
#   sql> @/path/to/Oracle-建表SQL.sql
```

- 执行 [Docs/Oracle-建表SQL.sql](Oracle-建表SQL.sql)（Oracle 引擎语法，幂等可重跑）。
- 验证 7 张表（SQL Workshop 里查表列表）：`PEOPLE / LEDGER_ACCESS / LEDGERS / MEMBERS / CATEGORIES / EXPENSES / BUDGETS`。

---

## 2. 部署转发服务（VM 上）

SSH 进 VM（`ssh -i 你的私钥 ubuntu@<公网IP>`）：

```bash
# ① 装 Node（Ubuntu 22.04+ 自带 node 不够新时）
sudo apt update
sudo apt install -y nodejs npm

# ② 拷代码到 /opt/xiaoliuji-sync
# 本地机器执行：
scp -i 你的私钥 Docs/oracle-sync-service/index.js ubuntu@<公网IP>:/tmp/
scp -i 你的私钥 Docs/oracle-sync-service/package.json ubuntu@<公网IP>:/tmp/
# VM 里：
sudo mkdir -p /opt/xiaoliuji-sync
sudo cp /tmp/index.js /tmp/package.json /opt/xiaoliuji-sync/
cd /opt/xiaoliuji-sync && npm i oracledb bcryptjs

# ③ 写环境变量（密码别提交进 git；systemd 用 EnvironmentFile）
sudo tee /opt/xiaoliuji-sync/.env <<'EOF'
ORACLE_HOST=你的host段
ORACLE_PORT=1521
ORACLE_SERVICE_NAME=你的服务名
ORACLE_USER=你的用户名
ORACLE_PASSWORD=你的密码
PORT=8080
EOF
sudo chmod 600 /opt/xiaoliuji-sync/.env
```

> 转发服务是纯 JS（无 TS），`node index.js` 直接跑。oracledb 默认 thin 模式，**不需要装 Instant Client**。

---

## 3. 注册 systemd 服务（开机自启 + 崩溃自拉起）

```bash
sudo tee /etc/systemd/system/xiaoliuji-sync.service <<'EOF'
[Unit]
Description=XiaoLiuJi Sync Forwarding Service
After=network.target

[Service]
WorkingDirectory=/opt/xiaoliuji-sync
EnvironmentFile=/opt/xiaoliuji-sync/.env
ExecStart=/usr/bin/node index.js
Restart=on-failure
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable xiaoliuji-sync
sudo systemctl start xiaoliuji-sync

# 看状态 / 日志
sudo systemctl status xiaoliuji-sync
sudo journalctl -u xiaoliuji-sync -f
```

---

## 4. 从本机验证服务已起来

```bash
# 登录（首次手机号+密码会建人）
curl -s -X POST http://<公网IP>:8080/login \
  -H "Content-Type: application/json" \
  -d '{"phone":"13800000001","password":"test1234"}'
# 期望：{"personId":"1","token":"..."}

# 拿到 token 后拉一次（验证连通 + 库通）
TOKEN="<上一步的 token>"
curl -s "http://<公网IP>:8080/pull?since=1970-01-01%2000:00:00&personId=1" -H "x-token: $TOKEN"
# 期望：{"rows":[]}
```

三条全通 = 服务器侧就绪。

---

## 5. 手机侧接上

两台手机打开 App → **设置 → 云同步（双手机共账）** 卡片：

| 字段 | 填什么 |
|---|---|
| 同步服务器地址 | `http://<公网IP>:8080` |
| 手机号 | 这台手机自己的手机号 |
| 密码 | 你定的登录密码 |

点"登录并开始同步"。两台都登录成功后：
- 前台每 30s 自动拉取，切后台自动停（`pull.ts` 的 `visibilitychange`）。
- 记一笔 → `afterLocalWrite()` 异步 push → 另一台 30s 内拉到并本地优先合并（`merge.ts` 不动）。
- 共账隔离：云端按 `personId` + `ledger_access` 表过滤，两台登同一组账本才互相看得到。

---

## 6. HTTPS（可选，后续再做）

- 手机浏览器访问 `http://IP:8080` 会被移动端"不安全"提示。
- 解法（部署阶段再定）：Nginx + Let's Encrypt（需一个域名），或 Oracle 自带 TLS 端点。
- 不阻塞当前联调——HTTP 能先跑通共账链路。

---

## 常见坑

- **数据库客户端连接端点没开"允许所有 IP"** → 手机/VM 连库被拒。建库时在 Oracle 控制台「网络访问」处确认选了"从任何位置进行安全访问"。
- **VM 安全列表没放 8080** → 服务起了但外部连不进。在控制台「VCN → 安全列表」加 TCP 8080 入站。
- **Oracle 引擎是 Oracle 库，不是 Postgres**：本套 SQL/驱动已按 Oracle 语法 + `oracledb`（`MERGE INTO` upsert、`to_timestamp`、`NUMBER` 布尔）写好，别混用 Postgres 的 `ON CONFLICT` / `pg`。
- **oracledb 默认 thin 模式**：纯 JS，Ubuntu 上无需装 Oracle Instant Client；若你要 thick 才需要装。
- **token 重启即失效**（内存 Map）→ VM 重启或系统更新后两台都要重登一次。低频场景可接受；要免重登再改无状态 token（HMAC 签名）。
- **密码别进 git**：`.env` 含 Oracle 密码，已 `chmod 600` 且不在仓库；仓库里 `Docs/oracle-sync-service/index.js` 无密码（全走环境变量）。

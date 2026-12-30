# 小六记 · Cloudflare Workers + D1 云同步部署清单（5 分钟 0 元上线）

> 方案优势：**永久免费额度极高**（Workers 每天 10 万次请求、D1 免费 5GB 存储与 500 万次/天读取）、**天然自带 HTTPS 域名**（不被手机浏览器混合内容拦截）、**无需抢机、无需维护 Linux 服务器**。

---

## 准备工作

1. 注册并登录 [Cloudflare 账号](https://dash.cloudflare.com/)（无需绑定信用卡，免费版即可）。
2. 本机已安装 Node.js（18+）。

---

## 第一步：安装依赖并登录 Cloudflare

打开终端，进入 `cloud-sync-worker` 目录：

```powershell
cd e:\消费记账软件\bill-analyzer\cloud-sync-worker
npm install
npx wrangler login
```

浏览器会自动打开 Cloudflare 授权页，点击「Allow」即可完成登录。

---

## 第二步：创建 D1 数据库并建表

1. 创建名为 `xiaoliuji-sync` 的免费 D1 数据库：

```powershell
npx wrangler d1 create xiaoliuji-sync
```

2. 命令输出里会出现一段 `database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"`，把这串 ID 填进 `cloud-sync-worker/wrangler.toml` 的 `database_id` 字段里。

3. 执行建表脚本（创建 `people`、`sync_sessions`、`ledger_access`、`sync_rows` 4 张表）：

```powershell
npm run db:init:remote
```

---

## 第三步：一键发布上线

```powershell
npm run deploy
```

几秒后终端会输出你的专属 HTTPS 同步地址，例如：
`https://xiaoliuji-sync-worker.你的子域名.workers.dev`

在浏览器里打开 `https://xiaoliuji-sync-worker.你的子域名.workers.dev/health`，看到以下内容说明已上线成功：

```json
{"ok":true,"service":"xiaoliuji-sync-worker"}
```

---

## 第四步：两台手机接入共账

1. **两台手机**都打开小六记 → 点击右上角 **⚙ 设置** → 找到 **「云同步（双手机共账）」**。
2. **同步服务器地址**都填上一步拿到的 `https://...workers.dev` 地址。
3. **各自输入手机号和密码**，点击 **「登录并开始同步」**（首次登录会自动注册账号）。
4. **绑定同一账本共享**（只需做一次）：
   - 手机 A 记一笔账后，用手机 A 的 `token` 调一次 `POST /share`（或在后续前端共享按钮中点击），把手机 A 的账本 ID 授权给手机 B 的手机号即可双向同步。

---

## 安全提示

- 请勿将填有真实 `database_id` 的个人配置或登录 `token` 公开分享。
- 如希望限制仅允许自己的 GitHub Pages 域名跨域访问，可在 Cloudflare 控制台 → Workers → Settings → Variables 中新增环境变量 `ALLOWED_ORIGIN = https://pgst9h8g4n-hub.github.io`。

# 小六记（bill-analyzer）

本地优先、支持双手机云同步与拍照 OCR 识别的家庭日常消费记账 PWA 应用。

## 核心功能

- **日常记账与明细**：首页本月/本周/昨日支出总览、快速手动记一笔、按月分组明细与分类分布条。
- **拍照 / 截图记账（OCR）**：智能模式优先调用百度云端 OCR（自动压缩与方向检测），额度耗尽或离线自动降级本地 Tesseract；内置防日期/单号混淆解析器与中文商户自动归类词库。
- **账单批量导入**：支持支付宝 CSV、微信 xlsx、抖音 PDF 解析导入。
- **预算与统计**：ECharts 多维收支统计、按月预算与超预算提醒、一键复制上月预算。
- **双手机共账云同步**：本地 IndexedDB 优先合并 + Cloudflare Workers & D1 云端同步，支持按手机号一键共享账本。
- **整库备份与恢复**：支持 6 张业务表一键 JSON 全量导出（自动跳过 OCR 密钥）与单事务原子恢复。

## 线上架构

- **前端静态站（PWA）**：SvelteKit (`@sveltejs/adapter-static`) + Tailwind CSS + Dexie，部署于 Cloudflare Pages（`https://jizhang.chdev.dpdns.org`）。
- **云同步服务**：`cloud-sync-worker/`（Cloudflare Workers + D1 SQLite，`https://sync.chdev.dpdns.org`）。
- **云端 OCR 代理**：`ocr-worker/`（Cloudflare Workers 转发百度 OCR，`https://ocr.chdev.dpdns.org/api/ocr`）。

## 本地开发与验证

```bash
# 安装依赖
npm install

# 启动本地开发服务
npm run dev

# 运行全量单元测试（Vitest）
npm test

# 类型与 Svelte 模板检查
npm run check

# 生产静态构建（输出至 build/）
npm run build
```

## 云端部署

- **云同步 Worker**：参考 [docs/Cloudflare-云同步部署清单.md](docs/Cloudflare-云同步部署清单.md)，进入 `cloud-sync-worker/` 执行 `npm run deploy`。
- **OCR 代理 Worker**：进入 `ocr-worker/` 执行 `npx wrangler deploy`。
- **前端站点**：推送到 GitHub `main` 分支触发 Cloudflare Pages 自动构建，或将 `build/` 目录上传至 Cloudflare Pages。

// 拉取循环（事件驱动，非 24h 轮询）：
//  - 仅在"前台"（页面可见）时每 interval 拉一次；切后台/锁屏（visibilitychange→hidden / pagehide）自动停。
//  - 每次"写操作"后由调用方触发一次 pullNow()（对方改一笔，你写账/刷新时立刻看到）。
//  - 断网静默：pullNow 拉失败不抛、不打断记账，下次进前台/手动刷再补。
//  - cloud() 是拉取端点（云函数/中转）；未配置时 pullNow 直接返回（纯本地照常工作）。

import { mergeCloudRows } from './merge';
import type { CloudRow } from './types';

// 拉取端点：返回比本地"最新 cloud_updated_at"更新或新增的云端行。
// 未配置云时传 null，pullNow 变 no-op。
export type CloudFetcher = () => Promise<CloudRow[]>;

export interface PullLoopOptions {
  fetcher: CloudFetcher;
  // 拉取间隔（ms）。前台才生效。默认 30s。
  intervalMs?: number;
  // 每轮拉取后回调（页面可用来刷新视图）
  onChanged?: (r: { added: number; updated: number; deleted: number; skipped: number }) => void;
}

export class PullLoop {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastTs = ''; // 上次拉取到的最大 updated_at（增量拉取）
  private readonly fetcher: CloudFetcher;
  private readonly intervalMs: number;
  private readonly onChanged?: PullLoopOptions['onChanged'];

  constructor(opts: PullLoopOptions) {
    this.fetcher = opts.fetcher;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.onChanged = opts.onChanged;
  }

  get configured(): boolean {
    return typeof this.fetcher === 'function';
  }

  // 手动/写操作后立刻拉一次。失败静默（不打断本地）。
  async pullNow(): Promise<void> {
    if (!this.configured) return;
    if (this.running) return; // 防重入
    this.running = true;
    try {
      const rows = await this.fetcher();
      if (rows && rows.length) {
        const res = await mergeCloudRows(rows);
        // 记录本轮最大时间戳，做增量
        for (const r of rows) if (r.updated_at > this.lastTs) this.lastTs = r.updated_at;
        if (this.onChanged) this.onChanged(res);
      }
    } catch {
      // 断网/云函数未就绪：静默，下次再拉
    } finally {
      this.running = false;
    }
  }

  // 起前台循环：页面可见时每 intervalMs 拉一次；隐藏/关闭自动停。
  start(): void {
    if (!this.configured) return;
    this.stop();
    const tick = () => this.pullNow();
    this.timer = setInterval(tick, this.intervalMs);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
      window.addEventListener('pagehide', this.onVisibility);
    }
    // 立刻拉一次，不等第一个 interval
    void this.pullNow();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
      window.removeEventListener('pagehide', this.onVisibility);
    }
  }

  private onVisibility = (): void => {
    const hidden = document.visibilityState === 'hidden';
    if (hidden) {
      this.stop(); // 后台/锁屏：停循环
    } else {
      this.start(); // 回前台：立即拉 + 恢复循环
    }
  };
}

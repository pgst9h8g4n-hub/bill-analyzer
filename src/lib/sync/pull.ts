// 拉取循环（事件驱动，非 24h 轮询）：
//  - 仅在"前台"（页面可见）时每 interval 拉一次；切后台/锁屏（visibilitychange→hidden / pagehide）自动暂停定时器。
//  - 切回前台时自动恢复定时器并立即拉一次（保留 visibility 监听，不会因一次锁屏永久停摆）。
//  - 断网静默：pullNow 拉失败不抛、不打断记账，下次进前台/手动刷再补。

import { mergeCloudRows } from './merge';
import type { CloudRow } from './types';

export type SyncStatus = 'idle' | 'syncing' | 'ok' | 'error';

// 拉取端点：返回比本地"最新 cloud_updated_at"更新或新增的云端行。
export type CloudFetcher = () => Promise<CloudRow[]>;

export interface PullLoopOptions {
  fetcher: CloudFetcher;
  // 拉取间隔（ms）。前台才生效。默认 30s。
  intervalMs?: number;
  // 每轮拉取后回调（页面可用来刷新视图）
  onChanged?: (r: { added: number; updated: number; deleted: number; skipped: number }) => void;
  // 同步状态变更回调
  onStatusChange?: (status: SyncStatus, error?: string) => void;
}

export class PullLoop {
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private listening = false;
  private running = false;
  private lastTs = ''; // 上次拉取到的最大 updated_at（增量拉取）
  private readonly fetcher: CloudFetcher;
  private readonly intervalMs: number;
  private readonly onChanged?: PullLoopOptions['onChanged'];
  private readonly onStatusChange?: PullLoopOptions['onStatusChange'];

  constructor(opts: PullLoopOptions) {
    this.fetcher = opts.fetcher;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.onChanged = opts.onChanged;
    this.onStatusChange = opts.onStatusChange;
  }

  get configured(): boolean {
    return typeof this.fetcher === 'function';
  }

  get isActive(): boolean {
    return this.active;
  }

  // 手动/写操作后立刻拉一次。失败静默（不打断本地）。
  async pullNow(): Promise<void> {
    if (!this.configured) return;
    if (this.running) return; // 防重入
    this.running = true;
    this.onStatusChange?.('syncing');
    try {
      const rows = await this.fetcher();
      if (rows && rows.length) {
        const res = await mergeCloudRows(rows);
        // 记录本轮最大时间戳，做增量
        for (const r of rows) if (r.updated_at > this.lastTs) this.lastTs = r.updated_at;
        if (this.onChanged) this.onChanged(res);
      }
      this.onStatusChange?.('ok');
    } catch (e) {
      // 断网/云函数未就绪：静默，不打断本地记账
      this.onStatusChange?.('error', e instanceof Error ? e.message : '网络异常');
    } finally {
      this.running = false;
    }
  }

  // 起前台循环：页面可见时每 intervalMs 拉一次；隐藏/关闭自动暂停，回前台自动恢复。
  start(): void {
    if (!this.configured) return;
    this.active = true;
    this.bindVisibility();
    this.startTimer();
    // 立刻拉一次，不等第一个 interval
    void this.pullNow();
  }

  // 彻底停止循环（如退出云同步）：清定时器并注销事件监听。
  stop(): void {
    this.active = false;
    this.pauseTimer();
    this.unbindVisibility();
  }

  private startTimer(): void {
    this.pauseTimer();
    this.timer = setInterval(() => {
      void this.pullNow();
    }, this.intervalMs);
  }

  private pauseTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private bindVisibility(): void {
    if (this.listening || typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
    }
    this.listening = true;
  }

  private unbindVisibility(): void {
    if (!this.listening || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
    }
    this.listening = false;
  }

  private onPageHide = (): void => {
    this.pauseTimer();
  };

  private onVisibility = (): void => {
    if (!this.active) return;
    if (document.visibilityState === 'hidden') {
      // 切后台/锁屏：仅暂停定时器，保留监听以便切回前台自动恢复
      this.pauseTimer();
    } else {
      // 回前台：恢复定时器并立即拉一次
      this.startTimer();
      void this.pullNow();
    }
  };
}

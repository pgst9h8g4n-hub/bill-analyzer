import { describe, it, expect } from 'vitest';
import { mergeOcrUsage } from '$lib/ocr/cloud';

// 前端额度合并：merged=max(本地,云端)；本地>云端时补报差额（base=云端值乐观锁）
describe('OCR 用量本地/云端合并', () => {
  it('两边相等：不补报', () => {
    const r = mergeOcrUsage({ accurate: 3, general: 1 }, { accurate: 3, general: 1 });
    expect(r.merged).toEqual({ accurate: 3, general: 1 });
    expect(r.backfill).toEqual({ accurate: null, general: null });
  });

  it('云端更高（另一台手机记的）：取云端，不补报', () => {
    const r = mergeOcrUsage({ accurate: 1, general: 0 }, { accurate: 5, general: 2 });
    expect(r.merged).toEqual({ accurate: 5, general: 2 });
    expect(r.backfill).toEqual({ accurate: null, general: null });
  });

  it('本地更高（历史计数/云端漏记）：补报差额，base=云端值', () => {
    const r = mergeOcrUsage({ accurate: 8, general: 2 }, { accurate: 3, general: 2 });
    expect(r.merged).toEqual({ accurate: 8, general: 2 });
    expect(r.backfill.accurate).toEqual({ delta: 5, base: 3 });
    expect(r.backfill.general).toBeNull();
  });

  it('云端从 0 起、本地有历史：整额补报 base=0', () => {
    const r = mergeOcrUsage({ accurate: 4, general: 0 }, { accurate: 0, general: 0 });
    expect(r.merged).toEqual({ accurate: 4, general: 0 });
    expect(r.backfill.accurate).toEqual({ delta: 4, base: 0 });
    expect(r.backfill.general).toBeNull();
  });

  it('两版本独立合并：一边补报一边取云端', () => {
    const r = mergeOcrUsage({ accurate: 10, general: 1 }, { accurate: 2, general: 6 });
    expect(r.merged).toEqual({ accurate: 10, general: 6 });
    expect(r.backfill.accurate).toEqual({ delta: 8, base: 2 });
    expect(r.backfill.general).toBeNull();
  });
});

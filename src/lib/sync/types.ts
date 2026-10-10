// 云端行信封：各表统一往 Postgres 上的形态。
// 本地行额外带 cloud_pk（云端主键反查）+ cloud_updated_at（本地已同步时间戳），做"本地优先"合并基准。
export type RowType = 'expense' | 'budget' | 'category' | 'member' | 'ledger' | 'user';

export interface CloudRow {
  // 云端主键：type + biz_key（稳定、跨设备识别"同一笔"）
  pk: string;
  type: RowType;
  // 业务键（同一笔在两台设备上唯一）
  biz_key: string;
  // 本地行的 JSON 字符串（完整字段）
  body: string;
  // 最后一次写/改时间（ISO）——拉取基准
  updated_at: string;
  // 删除标记（软删，做"本地优先"删除）
  deleted?: boolean;
}

// 本地行可选同步字段（Dexie v9 加入，老数据没有也不影响）
export interface SyncMeta {
  cloud_pk?: string;
  cloud_updated_at?: string;
}

export function makePk(type: RowType, bizKey: string): string {
  return `${type}:${bizKey}`;
}

export function bizKeyFor(type: RowType, id: number, ledgerId?: number, userKey?: string): string {
  // 同一笔在两台设备唯一：用"类型 + 本地主键"。
  // 跨设备主键可能不同（各自自增），所以首次上云时把本地 id 记进 cloud_pk，
  // 后续设备拉到后用 cloud_pk 对齐；真正"同一笔"靠业务键（如 ledger+paid_at+amount+merchant）。
  // 简化：先用本地 id 兜底；精确去重在 merge 里按"业务指纹"二次判重（见 merge.ts）。
  const ledgerPart = ledgerId != null ? `:l${ledgerId}` : '';
  return `${type}:${id}${ledgerPart}${userKey ? `:u${userKey}` : ''}`;
}

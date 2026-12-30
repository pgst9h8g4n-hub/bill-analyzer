// 云端行信封：各表统一往云端的形态。
// 本地行额外带 cloud_pk（云端主键，type:UUID 全局唯一）+ cloud_updated_at（本地已同步时间戳），
// 做"本地优先"合并基准。账本用 cloud_ledger_id（UUID）标识，杜绝跨用户本地自增 ID 碰撞串数据。
export type RowType = 'expense' | 'budget' | 'category' | 'member' | 'ledger' | 'user';

export interface CloudRow {
  // 云端主键：`${type}:${uuid}`，首次上云时生成并回写本地 cloud_pk
  pk: string;
  type: RowType;
  // 业务键（= pk 的 UUID 部分）
  biz_key: string;
  // 所属账本的全局 UUID（ledger 行即自身 cloud_ledger_id）
  ledger_cloud_id: string;
  // 本地行的 JSON 字符串（完整字段，含 cloud_ledger_id / category_cloud_pk 跨设备引用）
  body: string;
  // 最后一次写/改时间（ISO）——拉取基准
  updated_at: string;
  // 删除标记（墓碑，做"本地优先"删除同步）
  deleted?: boolean;
}

// 本地行可选同步字段（Dexie v9 加入，老数据没有也不影响）
export interface SyncMeta {
  cloud_pk?: string;
  cloud_updated_at?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

// cloud_pk 是否为新版 UUID 格式（旧版确定性小整数键如 expense:5:l1 返回 false）
export function isUuidPk(pk: unknown): boolean {
  return typeof pk === 'string' && isUuid(pk.split(':').slice(1).join(':'));
}

export function newCloudPk(type: RowType): string {
  return `${type}:${crypto.randomUUID()}`;
}

export function makePk(type: RowType, bizKey: string): string {
  return `${type}:${bizKey}`;
}

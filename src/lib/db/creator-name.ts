import { db } from '$lib/db';

// 本机记账人昵称：两台手机同账号记账时靠它区分谁记的。
// 只存本机 settings，不同步昵称本身——每台手机各设自己的（如陈航 / 妻子），
// 新建记录时把昵称盖章到 Expense.created_by_name，随记录一起上云。
const CREATOR_NAME_KEY = 'creator_name';

// 无昵称旧记录在统计/筛选里的归组名与筛选哨兵值（哨兵避免与真昵称「未标注」撞名）
export const UNLABELED_CREATOR_LABEL = '未标注';
export const UNLABELED_CREATOR_FILTER = '__unlabeled__';

export async function getCreatorName(): Promise<string> {
  try {
    const rec = await db.settings.get(CREATOR_NAME_KEY);
    return rec?.value?.trim() ?? '';
  } catch {
    return '';
  }
}

export async function setCreatorName(name: string): Promise<string> {
  const trimmed = name.trim().slice(0, 12);
  if (trimmed) {
    await db.settings.put({ key: CREATOR_NAME_KEY, value: trimmed });
  } else {
    await db.settings.delete(CREATOR_NAME_KEY);
  }
  return trimmed;
}

// 记录的记账人归组名：有昵称用昵称，旧记录/未设置时归「未标注」
export function creatorLabel(createdByName?: string | null): string {
  return createdByName?.trim() || UNLABELED_CREATOR_LABEL;
}

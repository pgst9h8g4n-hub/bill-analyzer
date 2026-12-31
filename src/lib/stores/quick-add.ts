import { writable } from 'svelte/store';

// 控制全局“随时记一笔”弹窗开关
export const quickAddOpen = writable<boolean>(false);

// 记账数据变更版本号：全局弹窗保存后递增，首页等视图自动刷新
export const expenseVersion = writable<number>(0);

export function openQuickAdd(): void {
  quickAddOpen.set(true);
}

export function closeQuickAdd(): void {
  quickAddOpen.set(false);
}

export function notifyExpenseChanged(): void {
  expenseVersion.update((n) => n + 1);
}

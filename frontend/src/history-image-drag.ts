import { createId } from './id';

export const historyImageDragType = 'application/x-nandou-history-images';

type ImageDrag = { id: string; count: number; add: () => Promise<boolean> };
let active: ImageDrag | undefined;

export function beginHistoryImageDrag(transfer: DataTransfer, count: number, add: ImageDrag['add']) {
  const id = createId();
  active = { id, count, add };
  transfer.effectAllowed = 'copy';
  transfer.setData(historyImageDragType, id);
  return () => { if (active?.id === id) active = undefined; };
}

export function historyImageDragCount(transfer: DataTransfer) {
  return transfer.types.includes(historyImageDragType) ? active?.count ?? 0 : 0;
}

export function takeHistoryImageDrag(transfer: DataTransfer) {
  if (!active || transfer.getData(historyImageDragType) !== active.id) return;
  const drag = active;
  active = undefined;
  return drag;
}

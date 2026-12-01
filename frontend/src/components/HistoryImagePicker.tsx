import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { beginHistoryImageDrag } from '../history-image-drag';
import { listTaskReferences } from '../task-references';
import type { WorkImage } from '../workbench-api';
import Icon from './Icon';
import ModalPortal from './ModalPortal';
import './history-image-picker.css';

type PickerImage = WorkImage & { thumbnail: string; available?: boolean };

export default function HistoryImagePicker({ anchor, pointer, taskId, originalUrl, results, close, add }: {
  anchor: HTMLElement; pointer: boolean; taskId?: string; originalUrl?: string; results: PickerImage[];
  close: () => void; add: (images: WorkImage[], signal: AbortSignal) => Promise<void>;
}) {
  const panel = useRef<HTMLElement>(null);
  const request = useRef<AbortController | null>(null);
  const endDrag = useRef<(() => void) | undefined>(undefined);
  const [originals, setOriginals] = useState<PickerImage[]>(() => originalUrl ? [{ url: originalUrl, name: '参考原图', thumbnail: originalUrl }] : []);
  const [loading, setLoading] = useState(Boolean(taskId));
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<PickerImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const [adding, setAdding] = useState(false);
  const dismiss = useRef(close);
  dismiss.current = close;

  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    void listTaskReferences(taskId, controller.signal).then(images => {
      if (!controller.signal.aborted) setOriginals(images.map(item => ({ ...item, name: `参考原图 ${item.index}`, thumbnail: item.url + '?preview=1' })));
    }).catch(() => {
      if (!controller.signal.aborted) setReadError('参考原图暂时无法读取。');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [taskId]);

  useLayoutEffect(() => {
    const node = panel.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(344, window.innerWidth - 24);
      const right = rect.right + 12 + width <= window.innerWidth - 12;
      const left = right ? rect.right + 12 : Math.max(12, rect.left - width - 12);
      node.style.left = `${left}px`;
      node.style.top = `${Math.max(12, Math.min(rect.top, window.innerHeight - node.offsetHeight - 12))}px`;
      node.style.transformOrigin = right ? 'left top' : 'right top';
    };
    const scroll = (event: Event) => { if (event.target instanceof Node && !node.contains(event.target)) place(); };
    const resize = new ResizeObserver(place);
    resize.observe(node);
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', scroll, true);
    if (!pointer) node.focus({ preventScroll: true });
    return () => {
      resize.disconnect(); window.removeEventListener('resize', place);
      document.removeEventListener('scroll', scroll, true);
    };
  }, [anchor, pointer]);

  useEffect(() => {
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !panel.current?.contains(event.target)) dismiss.current(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); dismiss.current(); anchor.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', escape);
      request.current?.abort(); endDrag.current?.();
    };
  }, [anchor]);

  async function addImages(images: PickerImage[]) {
    if (!images.length || request.current) return false;
    const controller = new AbortController();
    request.current = controller;
    setDragging(false); setAdding(true); setError('');
    try {
      await add(images, controller.signal);
      if (controller.signal.aborted) return false;
      close();
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '图片添加失败，请重试。');
      return false;
    } finally {
      if (!controller.signal.aborted) setAdding(false);
      request.current = null;
    }
  }

  function startDrag(event: DragEvent<HTMLButtonElement>, item: PickerImage) {
    const images = selection.some(image => image.url === item.url) ? selection : [item];
    endDrag.current?.();
    endDrag.current = beginHistoryImageDrag(event.dataTransfer, images.length, () => addImages(images));
    setDragging(true);
    const ghost = document.createElement('div');
    ghost.className = 'history-image-ghost';
    const source = event.currentTarget.querySelector('img');
    if (source) {
      const thumbnail = document.createElement('img');
      thumbnail.src = source.src; thumbnail.alt = ''; ghost.append(thumbnail);
    }
    if (images.length > 1) {
      const count = document.createElement('span');
      count.textContent = String(images.length); ghost.append(count);
    }
    document.body.append(ghost);
    event.dataTransfer.setDragImage(ghost, 38, 28);
    requestAnimationFrame(() => ghost.remove());
  }

  const tiles = (images: PickerImage[]) => <div className="history-image-tiles">{images.map(image => {
    const chosen = selection.some(item => item.url === image.url);
    return <button type="button" key={image.url} disabled={image.available === false || adding} aria-label={image.name} aria-pressed={chosen}
      title={image.available === false ? '此格式暂不能作为参考图' : image.name} draggable={image.available !== false && !adding}
      onClick={() => { setError(''); setSelection(items => chosen ? items.filter(item => item.url !== image.url) : [...items, image]); }}
      onDragStart={event => startDrag(event, image)} onDragEnd={() => { endDrag.current?.(); endDrag.current = undefined; setDragging(false); }}>
      <img src={image.thumbnail} alt="" draggable={false} loading="lazy" decoding="async"/>
      {chosen && <span className="history-image-check" aria-hidden="true"><Icon name="check" size={12}/></span>}
      <span>{image.name}</span>
    </button>;
  })}</div>;

  return <ModalPortal><section ref={panel} className="history-image-picker" role="dialog" aria-label="选用记录图片" tabIndex={-1} data-pointer={pointer || undefined}>
    <header><h3>选用记录图片</h3><button type="button" className="icon-button" aria-label="关闭图片选择" onClick={() => { close(); anchor.focus({ preventScroll: true }); }}><Icon name="close" size={16}/></button></header>
    <div className="history-image-groups">
      <section aria-label="参考原图"><h4>参考原图</h4>
        {loading ? <p role="status">正在读取…</p> : readError ? <p role="status">{readError}</p> : originals.length ? tiles(originals) : <p>此记录没有保存参考原图。</p>}
      </section>
      <section aria-label="生成图"><h4>生成图</h4>{results.length ? tiles(results) : <p>此记录没有可用的生成图。</p>}</section>
    </div>
    {error && <p role="alert" className="history-picker-error">{error}</p>}
    <footer><span role="status">{dragging ? '拖到输入框添加' : selection.length ? `已选 ${selection.length} 张` : '可多选或直接拖入输入框'}</span>
      <button type="button" className="primary-button" disabled={!selection.length || adding} onClick={() => void addImages(selection)}>{adding ? '正在添加…' : '添加为参考图'}</button>
    </footer>
  </section></ModalPortal>;
}

import { ownImageUrl, type WorkImage } from '../workbench-api';
import GlassTabs from './GlassTabs';
import GlassSelect from './GlassSelect';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Artwork, CloudTask, Job } from '../types';
import { useModalDialog } from '../useModalDialog';
import Icon from './Icon';
import GenerationMeter from './GenerationMeter';
import HistoryImagePicker from './HistoryImagePicker';
import { cloudDelivery } from '../cloud-contract';
import ModalPortal from './ModalPortal';
import { isCreditAmount, taskCostLabel } from '../credit-contract';
import { emptyHistoryState, filterArtworks, filterCloudTasks, historyTimestamp, INITIAL_HISTORY_FILTERS, isActiveJob, isTerminalTask, type HistoryFilters, type HistoryScope } from '../history-view-contract';
import '../history-refresh.css';
import { queueEstimateLabel } from '../queue-contract';
import TaskReferences from './TaskReferences';
import { ImageDetailPreview } from './QuickPreview';
import { authRequest } from '../auth';
import PermanentDeleteDialog, { canPurgeStatus } from './PermanentDeleteDialog';

function historyModelLabel(model: string) {
  if (model.startsWith('qwen_image_2.1_turbo')) return 'Qwen-Image-2.1 · Turbo';
  if (model.startsWith('qwen_image_2.1')) return 'Qwen-Image-2.1 · 标准';
  return ({'gpt-image-2.6-flare':'GPT Image 2.6 Flare','gpt-image-2.6-sunburst':'GPT Image 2.6 Sunburst','gpt-image-2.5-flare':'GPT Image 2.5 Flare','gpt-image-2.5-sunburst':'GPT Image 2.5 Sunburst','gemini-nano-banana-2.1':'Nano Banana 2.1'} as Record<string,string>)[model] ?? model;
}

function HistoryTime({ value, label = '提交时间' }: { value?: string; label?: string }) {
  const timestamp = historyTimestamp(value);
  return timestamp ? <time className="history-task-time" dateTime={timestamp.iso} title={label} aria-label={`${label} ${timestamp.label}`}>{timestamp.label}</time>
    : <span className="history-task-time">时间未记录</span>;
}

const PHASES: Record<Job['phase'], string> = {
  connecting: '正在提交', queued: '等待生成', loading: '正在准备模型', generating: '正在生成', stopping: '正在停止', complete: '生成完成', error: '生成未完成', interrupted: '已停止', background: '已停止等待', unknown: '结果待确认', delivery_pending: '本地缓存未完整',
};
export function isBusy(job: Job | null) { return Boolean(job && ['connecting', 'queued', 'loading', 'generating', 'stopping'].includes(job.phase)); }

function ArtworkImage({ artwork, thumbnail = false }: { artwork: Artwork; thumbnail?: boolean }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [artwork.url]);
  return failed ? <span className="image-unavailable"><Icon name="image" size={30} /><span>图像暂时无法预览</span><small>{artwork.locallySaved === false ? '可尝试打开远程原图，或刷新记录重新转存。' : '请刷新记录或检查图像服务。'}</small></span>
    : <img src={thumbnail && ownImageUrl(artwork.url) ? artwork.url + '?preview=1' : artwork.url} alt={artwork.prompt || '生成图像'} draggable={false} loading={thumbnail ? 'lazy' : 'eager'} onError={() => setFailed(true)} />;
}

function DownloadLink({ artwork, compact = false }: { artwork: Artwork; compact?: boolean }) {
  const remote = artwork.source === 'cloud' && artwork.locallySaved === false;
  const label = remote ? '打开远程原图' : '下载原图';
  return <a className={compact ? 'icon-button' : 'primary-button'} href={artwork.url} download={remote ? undefined : true}
    target={remote ? '_blank' : undefined} rel={remote ? 'noopener noreferrer' : undefined} title={label} aria-label={label}>
    <Icon name="download" size={compact ? 16 : 17} />{compact ? null : label}
  </a>;
}

export function GenerationStatus({ job: currentJob, preparation, stop }: { job?: Job; preparation?: string; stop: () => void }) {
  const [now, setNow] = useState(Date.now());
  const started = useRef(Date.now());
  // Preparation shares the status presentation without creating a generation task.
  const job: Job = currentJob ?? {id:'preparation',started:started.current,requested:0,completed:0,phase:'connecting'};
  const busy = isBusy(job);
  const queueWaiting = job.queue?.state === 'queued' && ['queued', 'stopping'].includes(job.phase);
  const phaseLabel = preparation ? '正在润色' : queueWaiting ? job.phase === 'stopping' ? '正在取消排队' : '等待本地生成'
    : job.phase === 'queued' && job.source === 'cloud' ? '云端等待生成'
    : job.phase === 'generating' && job.source !== 'cloud'
      ? job.restored ? '后台正在生成' : job.progressStage === 'finalizing' ? '正在解码与保存' : `正在生成第 ${Math.min(job.requested, (job.progressBatch ?? job.completed) + 1)} 张`
      : PHASES[job.phase];
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  return <div className={`generation-status ${job.phase === 'error' ? 'job-error' : ''}`}>
    {job.preview && busy ? <img className="job-preview" src={job.preview} alt="当前生成预览" /> : <div className="status-symbol" aria-hidden="true"><Icon name={busy ? 'spark' : job.phase === 'complete' ? 'check' : 'stop'} size={21} /></div>}
    <div className="status-text"><strong role="status">{phaseLabel}{!preparation && <span>{job.completed} / {job.requested} 张</span>}</strong>
      <p>{preparation ?? job.error ?? (queueWaiting && job.queue ? `前方 ${job.queue.ahead} 个任务 · 队列第 ${job.queue.position} 位 · 已等待 ${Math.floor(job.queue.waited_seconds)} 秒`
        : busy ? `已用时 ${Math.max(0, Math.floor((now - job.started) / 1000))} 秒${job.percent != null ? ` · ${Math.floor(job.percent * 100)}%` : ''}` : job.phase === 'background' ? '后台任务继续，可刷新创作记录确认结果。' : job.phase === 'complete' ? '图像已保存到创作记录。' : '已返回的图像保留在创作记录中。')}</p>
      {queueWaiting && job.queue ? <p className="queue-estimate">{queueEstimateLabel(job.queue)}</p> : null}
      {job.restored && busy ? <p className="queue-estimate">已恢复后台任务，完成后自动同步作品。</p> : null}
      {job.source === 'cloud' && isCreditAmount(job.taskCreditsCost) ? <p className="actual-task-cost">{taskCostLabel(job.taskCreditsCost, job.taskCostSettled, job.referenceBilling, job.estimatedCredits)}</p> : null}
      {busy && <GenerationMeter key={job.id} label={preparation ? '润色进度' : '图片生成进度'} value={job.percent}/>}
    </div>
    {busy && job.phase !== 'stopping' ? <button className="quiet-button stop-button" onClick={stop}><Icon name="stop" size={15} />{preparation ? '取消' : job.source === 'cloud' ? '停止等待' : queueWaiting ? '取消排队' : '停止'}</button> : null}
  </div>;
}

export default function History({ compare, onQuick, onVideo, artworks, cloudTasks, job, loading, error, refresh, stop, reuse, addReference, addHistoryImages, hideTask, currentUserId, isAdmin = false }: {
  compare: (...images:WorkImage[]) => void;
  onQuick: (image:WorkImage) => void;
  artworks: Artwork[]; job: Job | null; loading: boolean; error: string;
  cloudTasks: CloudTask[];
  refresh: () => void; stop: () => void; reuse: (artwork: Artwork, signal: AbortSignal) => Promise<void>;
  addReference: (artwork: Artwork, signal: AbortSignal) => Promise<void>;
  addHistoryImages: (images: WorkImage[], signal: AbortSignal) => Promise<void>;
  onVideo?: (artwork: Artwork) => void;
  hideTask: (taskId: string) => Promise<void>; isAdmin?: boolean; currentUserId: string;
}) {
  const [showRemoved, setShowRemoved] = useState(false);
  const [filter, setFilter] = useState<HistoryScope>('all');
  const [filters, setFilters] = useState<HistoryFilters>(INITIAL_HISTORY_FILTERS);
  const [visibleLimit, setVisibleLimit] = useState(40);
  useEffect(() => setVisibleLimit(40), [filter, filters, showRemoved]);
  const [selected, setSelected] = useState<Artwork | null>(null);
  const [purging, setPurging] = useState<{id:string; owner:string}>();
  const [picker, setPicker] = useState<{ artwork: Artwork; anchor: HTMLElement; pointer: boolean }>();
  const pendingPress = useRef<{ pointer: number; x: number; y: number; timer: number; anchor: HTMLElement } | undefined>(undefined);
  const handledPress = useRef<string | undefined>(undefined);
  const canPick = (item: Artwork) => ownImageUrl(item.url) && !item.hiddenAt && (!item.ownerId || item.ownerId === currentUserId);
  function stopHold() {
    const press = pendingPress.current;
    if (!press) return;
    window.clearTimeout(press.timer);
    delete press.anchor.dataset.holding;
    pendingPress.current = undefined;
  }
  useEffect(() => {
    const end = (event: Event) => { if (!(event instanceof PointerEvent) || event.pointerId === pendingPress.current?.pointer) stopHold(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') stopHold(); };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
    document.addEventListener('keydown', escape);
    return () => {
      stopHold(); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end); document.removeEventListener('keydown', escape);
    };
  }, []);
  function startHold(event: ReactPointerEvent<HTMLButtonElement>, artwork: Artwork) {
    if (event.button !== 0 || !event.isPrimary || !canPick(artwork)) return;
    stopHold(); handledPress.current = undefined;
    const anchor = event.currentTarget;
    anchor.dataset.holding = 'true';
    const timer = window.setTimeout(() => {
      stopHold(); handledPress.current = artwork.id;
      setPicker({ artwork, anchor, pointer: true });
    }, 380);
    pendingPress.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, anchor, timer };
  }
  const draftRequest = useRef<AbortController | null>(null);
  const [draftAction, setDraftAction] = useState<'retry' | 'reference' | null>(null);
  const [draftError, setDraftError] = useState('');
  useLayoutEffect(() => {
    setDraftAction(null); setDraftError('');
    return () => { draftRequest.current?.abort(); draftRequest.current = null; };
  }, [selected?.id]);
  const editDraftFromSelected = async (action: 'retry' | 'reference') => {
    if (!selected || draftRequest.current) return;
    const controller = new AbortController();
    draftRequest.current = controller;
    setDraftAction(action); setDraftError('');
    try {
      await (action === 'reference' ? addReference : reuse)(selected, controller.signal);
      if (!controller.signal.aborted) {
        setSelected(null);
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>('.composer [role=textbox]')?.focus({ preventScroll: true });
          window.scrollTo({ top: 0, behavior: 'instant' });
        });
      }
    } catch (cause) {
      if (!controller.signal.aborted) setDraftError(cause instanceof Error ? cause.message : '读取失败，请重试。');
    } finally {
      if (!controller.signal.aborted) { draftRequest.current = null; setDraftAction(null); }
    }
  };
  const [removing, setRemoving] = useState<{ id: string; count: number } | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const dialog = useRef<HTMLElement>(null);
  const removeDialog = useRef<HTMLElement>(null);
  useModalDialog(Boolean(selected), dialog, () => setSelected(null));
  useLayoutEffect(() => {
    const node = dialog.current;
    if (selected && node && !node.contains(document.activeElement)) {
      (node.querySelector<HTMLElement>('.detail-preview') ?? node).focus({preventScroll:true});
    }
  }, [selected?.id, selected?.url]);
  useModalDialog(Boolean(removing), removeDialog, () => { if (!removeBusy) setRemoving(null); });
  // Older gateways omit owner names. Read the existing admin directory once during a rolling release.
  const needsDirectory = isAdmin && artworks.some(item => item.ownerId && item.ownerName === undefined);
  const [directory, setDirectory] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    if (!needsDirectory || directory) return;
    const controller = new AbortController();
    void authRequest<{ users: { id: string; name: string }[] }>('admin/overview', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setDirectory(new Map(value.users.map(u => [u.id, u.name]))); })
      .catch(() => { /* History remains available when the admin overview is unavailable. */ });
    return () => controller.abort();
  }, [needsDirectory, directory]);
  const ownerLabel = (name?: string, email?: string, id?: string) =>
    [name ?? (id && directory?.get(id)), email].filter(Boolean).join(' · ');
  const appliedFilters = isAdmin ? filters : INITIAL_HISTORY_FILTERS;
  const displayedArtworks = artworks.filter(item => showRemoved || !item.hiddenAt);
  const displayedTasks = cloudTasks.filter(item => showRemoved || !item.studio_hidden_at);
  const visible = filterArtworks(displayedArtworks, filter, appliedFilters);
  const selectedIndex = selected ? visible.findIndex(item => item.id === selected.id) : -1;
  const navigateArtwork = (offset: number) => {
    if (selectedIndex < 0) return;
    const next = visible[selectedIndex + offset];
    if (!next) return;
    draftRequest.current?.abort(); draftRequest.current = null;
    setSelected(next);
    setVisibleLimit(limit => Math.max(limit, selectedIndex + offset + 1));
    dialog.current?.scrollTo({top: 0, behavior: 'instant'});
    dialog.current?.querySelector('.artwork-detail')?.scrollTo({top: 0, behavior: 'instant'});
  };
  const attentionTasks = filterCloudTasks(displayedTasks, filter, job, appliedFilters).filter(task => task.request_id !== job?.id && (['uploading', 'submitting', 'submitted', 'pending', 'processing', 'outcome_unknown', 'failed', 'cancelled'].includes(task.status) || (task.status === 'completed' && !cloudDelivery(task).complete)));
  const hasFilters = Object.entries(appliedFilters).some(([key, value]) => value !== INITIAL_HISTORY_FILTERS[key as keyof HistoryFilters]);
  const empty = emptyHistoryState({ scope: filter, loading, error, job, allCount: artworks.length, visibleCount: visible.length, attentionCount: attentionTasks.length, filtered: hasFilters });
  const firstImageByTask = new Map<string, string>();
  for (const item of visible) {
    if (item.taskId && !firstImageByTask.has(item.taskId)) firstImageByTask.set(item.taskId, item.id);
  }
  const owners = new Map<string, string>();
  for (const item of artworks) if (item.ownerId) owners.set(item.ownerId, ownerLabel(item.ownerName, item.ownerEmail, item.ownerId) || item.ownerId);
  for (const task of cloudTasks) if (task.studio_owner_id) owners.set(task.studio_owner_id, ownerLabel(task.studio_owner_name, task.studio_owner_email, task.studio_owner_id) || task.studio_owner_id);
  const modelOptions = [...new Set([...artworks.map(item => item.model), ...cloudTasks.map(task => task.model)].filter((model): model is string => Boolean(model)))];
  const canHide = (taskId: string | undefined) => {
    if (!taskId || (job?.id === taskId && isActiveJob(job))) return false;
    const artwork = artworks.find(item => item.taskId === taskId);
    const task = cloudTasks.find(item => (item.studio_task_id ?? item.request_id) === taskId);
    if (isAdmin) return task ? canPurgeStatus(task.status) : Boolean(artwork);
    return (!task || isTerminalTask(task)) && !artwork?.hiddenAt && !task?.studio_hidden_at;
  };
  const askRemove = (id: string) => {
    setSelected(null); setRemoveError('');
    if (isAdmin) {
      const artwork = artworks.find(item => item.taskId === id);
      const task = cloudTasks.find(item => (item.studio_task_id ?? item.request_id) === id);
      setPurging({id, owner: ownerLabel(artwork?.ownerName ?? task?.studio_owner_name,
        artwork?.ownerEmail ?? task?.studio_owner_email, artwork?.ownerId ?? task?.studio_owner_id) || '当前记录'});
      return;
    }
    setRemoving({ id, count: artworks.filter(item => item.taskId === id).length });
  };
  const confirmRemove = async () => {
    if (!removing || removeBusy) return;
    setRemoveBusy(true); setRemoveError('');
    try { await hideTask(removing.id); setRemoving(null); }
    catch (cause) { setRemoveError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setRemoveBusy(false); }
  };
  useEffect(() => {
    if (!selected) return;
    const latest = artworks.find(item => item.id === selected.id);
    if (latest && latest !== selected) setSelected(latest);
  }, [artworks, selected]);
  const canAddToBoard = selected && ownImageUrl(selected.url) && !selected.hiddenAt;
  const canMakeVideo = (item: Artwork) => onVideo && ownImageUrl(item.url) && !item.hiddenAt &&
    (!item.ownerId || item.ownerId === currentUserId) && item.mimeType !== 'image/svg+xml' && !/\.svg$/i.test(item.url);
  const canAddReference = canAddToBoard && selected && !/^(?:image\/gif|image\/svg\+xml)$/.test(selected.mimeType ?? '')
    && !/\.(?:gif|svg)(?:[?#]|$)/i.test(selected.url);
  function compareOriginals(images: WorkImage[]) {
    if (!selected) return;
    compare(...images, {url:selected.url, name:'生成图'});
    setSelected(null);
  }
  return <section className="history-section" aria-labelledby="history-title">
    <div className="history-toolbar"><div className="history-heading"><h2 id="history-title">创作记录</h2><span className="history-count">{isAdmin ? '全部账号' : '仅自己可见'} · {visible.length} 张</span></div>
    <GlassTabs className="history-tabs segmented" role="tablist" aria-label="创作记录范围">
      <button role="tab" aria-selected={filter === 'all'} className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>{isAdmin ? '全部作品' : '全部'}</button>
      <button role="tab" aria-selected={filter === 'current'} className={filter === 'current' ? 'selected' : ''} onClick={() => setFilter('current')} title="仅展示本页面打开后生成的作品">本次生成</button>
    </GlassTabs>
    <button className="history-refresh-button" onClick={refresh} disabled={loading} aria-label="刷新创作记录" title="刷新创作记录"><Icon name="refresh" size={16} className={loading ? 'spinning' : ''} /><span>{loading ? '读取中' : '刷新'}</span></button></div>
    {isAdmin ? <details className="rail-filters"><summary>筛选作品{hasFilters ? ' · 已筛选' : ''}</summary><div className="history-admin-filters" aria-label="作品筛选"><label className="history-audit-toggle"><input type="checkbox" checked={showRemoved} onChange={e => setShowRemoved(e.target.checked)}/>包含用户已移除的记录</label>
      <GlassSelect label="账号" value={filters.owner} onChange={owner => setFilters(previous => ({...previous, owner}))} options={[{value:'',label:'全部账号'}, ...[...owners].map(([value,label]) => ({value,label}))]} />
      <GlassSelect label="模型" value={filters.model} onChange={model => setFilters(previous => ({...previous, model}))} options={[{value:'',label:'全部模型'}, ...modelOptions.map(value => ({value,label:historyModelLabel(value)}))]} />
      <GlassSelect label="时间" value={String(filters.days)} onChange={days => setFilters(previous => ({...previous, days:Number(days)}))} options={[{value:'0',label:'全部时间'},{value:'1',label:'最近 24 小时'},{value:'7',label:'最近 7 天'},{value:'30',label:'最近 30 天'}]} />
      <GlassSelect label="状态" value={filters.status} onChange={status => setFilters(previous => ({...previous, status:status as HistoryFilters['status']}))} options={[{value:'all',label:'全部状态'},{value:'completed',label:'已生成'},{value:'active',label:'进行中 / 待确认'},{value:'failed',label:'失败 / 已取消'}]} />
      {hasFilters ? <button className="text-button" onClick={() => setFilters(INITIAL_HISTORY_FILTERS)}>清除筛选</button> : null}
    </div></details> : null}
    {job && job.source !== 'cloud' && job.phase !== 'complete' && !isBusy(job) ? <GenerationStatus job={job} stop={stop} /> : null}

    {error ? <p className="history-error" role="alert">创作记录读取失败：{error}</p> : null}
    {visible.length ? <div className="artwork-grid">
      {visible.slice(0, visibleLimit).map(artwork => <article className="artwork" key={artwork.id}>
        <button className="artwork-open" onPointerDown={event => startHold(event, artwork)} onPointerMove={event => {
          const press = pendingPress.current;
          if (press?.pointer === event.pointerId && Math.hypot(press.x - event.clientX, press.y - event.clientY) > 8) stopHold();
        }} onPointerLeave={stopHold} onClick={event => {
          if (event.detail > 0 && handledPress.current === artwork.id) { handledPress.current = undefined; return; }
          setPicker(undefined); setSelected(artwork);
        }} title={canPick(artwork) ? '点击查看，长按选用原图和生成图' : undefined} aria-label={`查看图像 ${artwork.prompt.slice(0, 30) || '创作记录'}`}>
          <ArtworkImage artwork={artwork} thumbnail />
          <span className="artwork-expand"><Icon name="expand" size={20} /></span>
        </button>
        {canMakeVideo(artwork) && <button className="quiet-button history-video-action" onClick={() => onVideo?.(artwork)}><Icon name="video" size={15}/>做成视频</button>}
        <div className="artwork-info"><p>{artwork.prompt || '生成图像'}</p>{artwork.resultWarning && <small className="delivery-warning">{artwork.resultWarning}</small>}<HistoryTime value={artwork.generatedAt} />{isAdmin ? <span className="artwork-owner">{ownerLabel(artwork.ownerName, artwork.ownerEmail, artwork.ownerId) || '历史管理员作品'}{artwork.hiddenAt ? <em>用户已移除</em> : null}</span> : null}<div><span>{(artwork.batchSize ?? 0) > 1 && artwork.batchIndex != null && `第 ${artwork.batchIndex + 1}/${artwork.batchSize} 张 · `}{artwork.width && artwork.height ? `${artwork.width} × ${artwork.height}` : '图像'}</span><span className="artwork-card-actions">
          {canPick(artwork) && <button className="icon-button" title="选用原图或生成图" aria-label="选用记录图片" aria-haspopup="dialog" onClick={event => setPicker({ artwork, anchor: event.currentTarget, pointer: event.detail > 0 })}><Icon name="layers" size={15}/></button>}
          <DownloadLink artwork={artwork} compact />{canHide(artwork.taskId) ? <button onClick={() => askRemove(artwork.taskId!)} title="从我的记录中移除整个任务" aria-label="删除任务记录" className="history-delete-button"><Icon name="trash" size={15} /><span>删除</span></button> : null}</span></div>{artwork.source === 'cloud' && (!artwork.taskId || firstImageByTask.get(artwork.taskId) === artwork.id) ? <p className="task-cost">{taskCostLabel(artwork.taskCreditsCost, artwork.taskCostSettled, artwork.referenceBilling, artwork.estimatedCredits)}</p> : null}{artwork.source === 'cloud' && artwork.locallySaved === false ? <p className="delivery-warning">{artwork.downloadError ?? '本地缓存未完成；远程原图可能到期，请及时保存。'}</p> : null}</div>
      </article>)}
      {visible.length > visibleLimit && <button className="quiet-button" onClick={() => setVisibleLimit(limit => limit + 40)}>查看更多作品</button>}
    </div> : null}
    {empty && empty.kind !== 'active' ? <div className={`empty-history empty-${empty.kind}`} role="status"><div className="empty-history-art"><Icon name={empty.kind === 'loading' ? 'refresh' : 'emptyImage'} size={46} className={empty.kind === 'loading' ? 'spinning' : ''} /></div>
      <h3>{empty.title}</h3>{empty.description && <p>{empty.description}</p>}
      {empty.kind === 'current-with-history' ? <button className="quiet-button" onClick={() => setFilter('all')}>查看全部作品 <Icon name="arrow" size={15} /></button> : empty.kind === 'error' ? <button className="quiet-button" onClick={refresh}>重新读取</button> : empty.kind === 'filtered' ? <button className="quiet-button" onClick={() => setFilters(INITIAL_HISTORY_FILTERS)}>清除筛选</button> : null}
    </div> : null}
    {attentionTasks.length > 0 && <details className="history-task-summary">
      <summary>未完成任务 · {attentionTasks.length}</summary>
      <div className="cloud-task-list">{attentionTasks.map(task => <div key={task.request_id}>
        <header><strong>{({uploading:'上传中',submitting:'提交待确认',submitted:'等待生成',pending:'等待生成',processing:'生成中',outcome_unknown:'结果待确认',failed:'生成失败',cancelled:'已取消',completed:'结果待保存'} as Record<string,string>)[task.status]}</strong>
          {canHide(task.studio_task_id ?? task.request_id) && isTerminalTask(task)
            ? <button type="button" onClick={() => askRemove(task.studio_task_id ?? task.request_id)}>移除记录</button>
            : !isTerminalTask(task) || task.status === 'completed' ? <button type="button" onClick={refresh} disabled={loading}>刷新状态</button> : null}
        </header>
        <span>{historyModelLabel(task.model)}{isAdmin && task.studio_owner_email ? ' · '+ownerLabel(task.studio_owner_name, task.studio_owner_email, task.studio_owner_id) : ''}{isAdmin && task.studio_hidden_at ? ' · 已移除' : ''}</span>
        <HistoryTime value={task.created_utc} />
        {task.error || task.poll_error || cloudDelivery(task).message ? <p>{task.error ?? cloudDelivery(task).message ?? task.poll_error}</p> : null}
        {isTerminalTask(task) && <small>{taskCostLabel(task.credits_cost ?? undefined, true, task.reference_billing, task.estimated_credits)}</small>}
      </div>)}</div>
    </details>}
    {picker && <HistoryImagePicker key={picker.artwork.id} anchor={picker.anchor} pointer={picker.pointer}
      taskId={picker.artwork.source === 'quick' ? undefined : picker.artwork.taskId}
      originalUrl={picker.artwork.originalUrl && ownImageUrl(picker.artwork.originalUrl) ? picker.artwork.originalUrl : undefined}
      results={artworks.filter(item => canPick(item) && (item.id === picker.artwork.id || picker.artwork.taskId && item.taskId === picker.artwork.taskId))
        .map((item, index) => ({ url: item.url, name: `生成图 ${item.batchIndex != null ? item.batchIndex + 1 : index + 1}`, thumbnail: item.url + '?preview=1',
          available: !/^(?:image\/gif|image\/svg\+xml)$/.test(item.mimeType ?? '') && !/\.(gif|svg)(?:[?#]|$)/i.test(item.url) }))}
      close={() => setPicker(undefined)} add={addHistoryImages}/>}
    {selected ? <ModalPortal><div className="modal-backdrop artwork-backdrop" onClick={() => setSelected(null)}>
      <section ref={dialog} tabIndex={-1} className="artwork-modal modal" role="dialog" aria-modal="true" aria-label="图像详情" onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing ||
            (event.target as HTMLElement).closest('input,textarea,select,[contenteditable="true"]')) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault(); navigateArtwork(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}>
        <button className="icon-button artwork-modal-close" onClick={() => setSelected(null)} aria-label="关闭图像详情"><Icon name="close" /></button>
        <nav className="artwork-navigation" aria-label="切换创作记录">
          <button className="quiet-button" aria-disabled={selectedIndex <= 0} onClick={() => navigateArtwork(-1)} title="上一张（←）"><Icon name="chevron" className="previous-icon" size={16} />上一张</button>
          <span role="status" aria-live="polite">{selectedIndex >= 0 ? (selectedIndex + 1) + ' / ' + visible.length : '当前图片'}</span>
          <button className="quiet-button" aria-disabled={selectedIndex < 0 || selectedIndex >= visible.length - 1} onClick={() => navigateArtwork(1)} title="下一张（→）">下一张<Icon name="chevron" className="next-icon" size={16} /></button>
        </nav>
        <div className="artwork-full"><ImageDetailPreview key={selected.id + selected.url} image={{url:selected.url,name:selected.prompt || '生成图像',width:selected.width,height:selected.height}} /></div>
        <div className="artwork-detail" key={selected.id}><h2>图像详情</h2><p className="detail-prompt">{selected.prompt || '此图像没有提示词记录。'}</p>
          {selected.generationPrompt && <details className="polished-prompt"><summary>润色后的提示词</summary><p className="detail-prompt">{selected.generationPrompt}</p></details>}
          <dl><dt>提交时间</dt><dd><HistoryTime value={selected.generatedAt} /></dd>{historyTimestamp(selected.completedAt) ? <><dt>完成时间</dt><dd><HistoryTime value={selected.completedAt} label="完成时间" /></dd></> : null}{selected.width && selected.height ? <><dt>尺寸</dt><dd>{selected.width} × {selected.height} px</dd></> : null}{selected.seed != null ? <><dt>种子</dt><dd>{selected.seed}</dd></> : null}{selected.steps != null ? <><dt>步数</dt><dd>{selected.steps}</dd></> : null}{selected.duration != null ? <><dt>{selected.source === 'cloud' ? '生成耗时' : '请求耗时'}</dt><dd>{selected.duration.toFixed(1)} 秒</dd></> : null}{selected.model ? <><dt>模型</dt><dd>{selected.model}</dd></> : null}{selected.source === 'cloud' ? <><dt>任务积分</dt><dd>{taskCostLabel(selected.taskCreditsCost, selected.taskCostSettled, selected.referenceBilling, selected.estimatedCredits)}</dd></> : null}</dl>
          {selected.resultWarning && <p className="delivery-warning">{selected.resultWarning}</p>}
          {selected.source === 'cloud' ? <p className={selected.locallySaved ? 'delivery-saved' : 'delivery-warning'}>{selected.locallySaved ? '原图已保存到本地。' : selected.downloadError ?? '本地缓存未完成；远程结果可能到期。可刷新创作记录重试转存。'}</p> : null}
          {isAdmin ? <p className="artwork-owner">所属账号：{ownerLabel(selected.ownerName, selected.ownerEmail, selected.ownerId) || '历史管理员作品'}{selected.hiddenAt ? ' · 用户已移除' : ''}</p> : null}
          {selected.source !== 'quick' && selected.taskId ? <TaskReferences taskId={selected.taskId} compare={canAddToBoard ? compareOriginals : undefined} /> : null}
          {draftError && <p className="history-error" role="alert">{draftError}</p>}
          <div className="detail-actions"><DownloadLink artwork={selected} />{canAddToBoard && <>{selected.originalUrl && <button className="quiet-button" onClick={() => compareOriginals([{url:selected.originalUrl!,name:'参考原图 1'}])}>原图与生成图一起对比</button>}<button className="quiet-button" onClick={() => { setSelected(null); compare({url:selected.url,name:selected.prompt || '创作图片'}); }}>添加到画布</button>{selected.mimeType !== 'image/gif' && !/\.(?:gif|svg)$/i.test(selected.url) && <button className="quiet-button" onClick={() => { setSelected(null); onQuick({url:selected.url,name:selected.prompt || '创作图片',width:selected.width,height:selected.height}); }}>快捷修图</button>}</>}{canAddReference && <button className="quiet-button" disabled={draftAction !== null} onClick={() => void editDraftFromSelected('reference')}>{draftAction === 'reference' ? '正在添加…' : '用作参考图'}</button>}{selected.source !== 'quick' && <button className="quiet-button" disabled={draftAction !== null} onClick={() => void editDraftFromSelected('retry')}>{draftAction === 'retry' ? '正在读取…' : '再试一次'}</button>}{canHide(selected.taskId) ? <button className="quiet-button" onClick={() => askRemove(selected.taskId!)}><Icon name="trash" size={15} />移除任务</button> : null}</div>
          {canMakeVideo(selected) && <button className="quiet-button" onClick={() => { setSelected(null); onVideo?.(selected); }}><Icon name="video" size={16}/>做成视频</button>}
          {selected.metadata ? <details><summary>生成信息</summary><pre>{selected.metadata}</pre></details> : null}
        </div>
      </section>
    </div></ModalPortal> : null}
    {purging && <PermanentDeleteDialog taskId={purging.id} description={`${purging.owner} · ${purging.id}`} close={() => setPurging(undefined)} complete={refresh} />}
    {removing ? <ModalPortal><div className="modal-backdrop" onClick={() => { if (!removeBusy) setRemoving(null); }}><section className="history-remove-dialog modal" ref={removeDialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="history-remove-title" onClick={event => event.stopPropagation()}>
      <h2 id="history-remove-title">删除我的任务记录？</h2><p>仅从你的常规记录中隐藏，图片文件与管理员审计记录仍保留。{removing.count > 1 ? `此任务的 ${removing.count} 张图片会一并移除。` : ''}</p>
      {removeError ? <p className="history-error" role="alert">{removeError}</p> : null}
      <div><button className="quiet-button" data-autofocus onClick={() => setRemoving(null)} disabled={removeBusy}>取消</button><button className="primary-button" onClick={() => void confirmRemove()} disabled={removeBusy}>{removeBusy ? '正在删除' : '确认删除'}</button></div>
    </section></div></ModalPortal> : null}
  </section>;
}

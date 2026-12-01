import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent } from 'react';
import { accountStorageKey } from '../account-storage';
import { authRequest } from '../auth';
import { createId } from '../id';
import { instructionsOnly, referenceDragType } from '../reference-mentions';
import { useDraft } from '../useDraft';
import {
  bindVideoPrompt, downloadStoryboard, isVideoActive, makeDraft, makeProject, makeShot, renderTicket, restoreVideoDraft, updateModel, videoMoney, videoPrompt, videoRequest,
  ROLE_LABELS, VIDEO_INPUTS, VIDEO_PROMPT_LIMIT, VIDEO_ROLES, type VideoConfig, type VideoHistoryPage, type VideoInput, type VideoJob,
  type VideoProject, type VideoQuote, type VideoRole, type VideoShot, type VideoTicket, type VideoTrim,
} from '../video-studio';
import { uploadImage, type WorkImage } from '../workbench-api';
import GlassSelect from './GlassSelect';
import GlassTabs from './GlassTabs';
import GenerationMeter from './GenerationMeter';
import Icon from './Icon';
import PromptEditor from './PromptEditor';
import { VideoAssetsDialog, VideoDialog, VideoPromptDialog, VideoScriptDialog, VideoTemplateDialog, videoThumbnail } from './VideoDialogs';
import './video-workspace.css';

type ImportImage = { key: string; asset: WorkImage };
type PreviewClip = VideoTrim & { job: VideoJob };
const statusLabel = { queued: '排队中', submitting: '提交中', processing: '正在生成', delivery_pending: '正在转存',
  outcome_unknown: '结果待确认', completed: '已完成', failed: '失败' };
const sampleShots = [
  { name: '商品全貌', prompt: '以斜上方的完整商品构图为首帧，缓慢推近水彩盒，保留盒盖、色块排列和画笔。' },
  { name: '水彩色块', prompt: '镜头从色块近景缓慢横移，展示盒沿与相邻颜色，保持原商品结构。' },
  { name: '收尾留白', prompt: '镜头轻微后拉，露出完整的水彩盒和画笔。末尾停住，留下后期排版空间。' },
];
const options = (values: string[]) => values.map(value => ({ value, label: value }));
const shortName = (name: string) => name.trim() || '未命名镜头';
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const shotDragType = 'application/x-nandou-video-shot';

const videoDate = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

function useVideoJobs(path: string) {
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ path: string; jobs: VideoJob[]; next: string | null; error: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let active = false;
    let running = false;
    const read = async () => {
      if (running || controller.signal.aborted || document.hidden) return;
      running = true;
      try {
        const result = await videoRequest<VideoJob[] | VideoHistoryPage>(path, undefined, controller.signal);
        if (!controller.signal.aborted) {
          const jobs = Array.isArray(result) ? result : result.items;
          active = jobs.some(isVideoActive);
          setSnapshot({ path, jobs, next: Array.isArray(result) ? null : result.next, error: '' });
        }
      } catch (error) {
        if (!controller.signal.aborted) setSnapshot(old => ({ path, jobs: old?.path === path ? old.jobs : [],
          next: old?.path === path ? old.next : null, error: errorMessage(error) }));
      } finally {
        running = false;
        if (active && !controller.signal.aborted) timer = setTimeout(() => void read(), 1400);
      }
    };
    const reveal = () => { clearTimeout(timer); if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', reveal);
    window.addEventListener('online', reveal);
    void read();
    return () => {
      controller.abort(); clearTimeout(timer);
      document.removeEventListener('visibilitychange', reveal);
      window.removeEventListener('online', reveal);
    };
  }, [path, refresh]);
  return { jobs: snapshot?.path === path ? snapshot.jobs : [], error: snapshot?.path === path ? snapshot.error : '',
    next: snapshot?.path === path ? snapshot.next : null, loading: Boolean(path && snapshot?.path !== path),
    refreshJobs: () => setRefresh(value => value + 1) };
}

export function videoSegmentKeys(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const start = buttons.indexOf(event.target as HTMLButtonElement);
  if (start < 0 || !buttons.length) return;
  event.preventDefault();
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    (start + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
  buttons[index].focus();
  buttons[index].click();
}

function withAsset(project: VideoProject, asset: WorkImage) {
  return project.assets.some(item => item.url === asset.url) ? project.assets : [...project.assets, { ...asset, id: createId() }];
}

function attachToVacancy(shot: VideoShot, url: string, inputs: VideoInput[]): VideoShot {
  const input = shot.input === 'text' && inputs.includes('first') ? 'first' : shot.input;
  if (!inputs.includes(input)) return shot;
  const roles = VIDEO_ROLES[input];
  if (shot.input !== 'text' && roles.some(role => shot.refs[role] === url)) return shot;
  const target = roles.find(role => !shot.refs[role]);
  return target ? { ...shot, input, refs: { ...shot.refs, [target]: url } } : shot;
}

function previewClip(shot: VideoShot, job: VideoJob): PreviewClip {
  return { job, id: job.id, start: shot.trim?.id === job.id ? shot.trim.start : 0,
    end: shot.trim?.id === job.id ? shot.trim.end : job.duration };
}

function TrimFields({ clip, change }: { clip: PreviewClip; change: (trim: VideoTrim) => void }) {
  const [start, setStart] = useState(String(clip.start));
  const [end, setEnd] = useState(String(clip.end));
  const a = Number(start), b = Number(end);
  const valid = start !== '' && end !== '' && a >= 0 && b <= clip.job.duration && b - a >= .25;
  return <div className="video-trim">
    <label>入点（秒）<input type="number" min="0" max={clip.job.duration} step=".01" value={start} onChange={event => setStart(event.target.value)}/></label>
    <label>出点（秒）<input type="number" min="0" max={clip.job.duration} step=".01" value={end} onChange={event => setEnd(event.target.value)}/></label>
    <button className="quiet-button" disabled={!valid || (a === clip.start && b === clip.end)} onClick={() => change({ id: clip.id, start: a, end: b })}>应用裁剪</button>
    {!valid && <p className="panel-note">保留时长至少 0.25 秒。</p>}
  </div>;
}

export default function VideoWorkspace({ config, artworks, incoming, consumeIncoming, onCanvas }: {
  config: VideoConfig; artworks: WorkImage[]; incoming: ImportImage | null;
  consumeIncoming: (key: string) => void; onCanvas: (asset: WorkImage) => void;
}) {
  const [initial] = useState(() => makeDraft(config.models));
  const [draft, setDraft, ready, draftError] = useDraft(accountStorageKey('video-projects-v1'), initial, restoreVideoDraft);
  const sidebarId = useId();
  const [sidebar, setSidebar] = useState<'assets' | 'history'>('assets');
  const [historyScope, setHistoryScope] = useState<'all' | 'project'>('all');
  const [historyPage, setHistoryPage] = useState<{ scope: string; cursors: string[] }>();
  const [openRecord, setOpenRecord] = useState<VideoJob>();
  const board = draft.mode === 'board';
  const boardProject = draft.projects.find(item => item.id === draft.selected) ?? draft.projects[0];
  const project = board ? boardProject : draft.quick;
  const shot = project.shots.find(item => item.id === project.selected) ?? project.shots[0];
  const shotIndex = project.shots.indexOf(shot);
  const include = [...new Set(project.shots.flatMap(item => [item.sourceVersion, item.version]).filter(Boolean))].join(',');
  const { jobs, error: historyError, refreshJobs: refreshProject } = useVideoJobs(ready ? 'jobs?project=' + project.id + '&include=' + encodeURIComponent(include) : '');
  const scope = historyScope === 'project' ? project.id : 'all';
  const cursors = historyPage?.scope === scope ? historyPage.cursors : [];
  const historyPath = new URLSearchParams();
  if (historyScope === 'project') historyPath.set('project', project.id);
  if (cursors.length) historyPath.set('before', cursors[cursors.length - 1]);
  const history = useVideoJobs(ready && sidebar === 'history' ? 'history?' + historyPath : '');
  const records = history.jobs;
  const inspectedRecord = openRecord && (records.find(item => item.id === openRecord.id) ?? openRecord);
  const refreshJobs = () => { refreshProject(); if (sidebar === 'history') history.refreshJobs(); };
  const model = config.models.find(item => item.id === shot.model) ?? config.models[0];
  const [panel, setPanel] = useState<'edit' | 'versions'>('edit');
  const [dragAsset, setDragAsset] = useState<string>();
  const [assetTarget, setAssetTarget] = useState<'preview' | VideoRole>();
  const [draggingShot, setDraggingShot] = useState<string>();
  const [shotTarget, setShotTarget] = useState<{ id: string; after: boolean }>();
  const shotRail = useRef<HTMLDivElement>(null);
  const priorShotPositions = useRef<Map<string, number> | undefined>(undefined);
  const [dialog, setDialog] = useState<VideoRole | 'assets' | 'script' | 'prompt' | 'templates' | 'sequence-templates' | 'export' | 'remove-shot' | 'delete-project' | 'finalize' | 'paid'>();
  const [projectDelete, setProjectDelete] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const execution = config.mode;
  const availableInputs = execution === 'live' ? model.live_inputs ?? model.inputs : model.inputs;
  const availableRatios = model.ratios ?? config.ratios;
  const draftAllowed = model.draft && model.resolutions.includes('480p');
  const finalModel = config.models.find(item => item.id === 'seedance');
  const finalResolutions = finalModel?.enabled !== false ? (finalModel?.resolutions ?? []).filter(value => ['1080p', '4K'].includes(value)) : [];
  const [quoting, setQuoting] = useState(false);
  const [paid, setPaid] = useState<{ ticket: ReturnType<typeof renderTicket>; estimate: VideoQuote }>();
  const quoteRequest = useRef<{ controller: AbortController; shot: VideoShot } | null>(null);
  const [finalResolution, setFinalResolution] = useState('1080p');
  const [videoToHide, setVideoToHide] = useState<VideoJob>();
  const [hideBusy, setHideBusy] = useState(false);
  const [hideError, setHideError] = useState('');
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const [composerState, setComposerState] = useState<{ shot: string; message: string; busy?: boolean }>();
  const [showComposition, setShowComposition] = useState(false);
  const [sequence, setSequence] = useState<{ clips: PreviewClip[]; index: number }>();
  const [busyIds, setBusyIds] = useState(new Set<string>());
  const submissions = useRef(new Set<string>());
  const currentImport = useRef<string | undefined>(undefined);
  const player = useRef<HTMLVideoElement>(null);
  const projectIndex = useMemo(() => new Map([draft.quick, ...draft.projects].map(item => [item.id, item])), [draft.quick, draft.projects]);
  const recordTitle = (item: VideoJob) => {
    const source = projectIndex.get(item.project);
    if (item.action === 'export') return source ? `${source.name.trim() || '未命名短片'} · 成片` : '成片导出';
    const sourceShot = source?.shots.find(candidate => candidate.id === item.shot);
    return sourceShot ? shortName(sourceShot.name) : item.prompt_excerpt || '视频片段';
  };
  const recordProject = inspectedRecord && projectIndex.get(inspectedRecord.project);
  const recordShot = recordProject?.shots.find(item => item.id === inspectedRecord?.shot);
  const projectById = (id: string, change: (item: VideoProject) => VideoProject) => void setDraft(value => ({
    ...value, quick: value.quick.id === id ? change(value.quick) : value.quick,
    projects: value.projects.map(item => item.id === id ? change(item) : item),
  }));
  const patchProject = (change: (item: VideoProject) => VideoProject) => projectById(project.id, change);
  const patchShot = (change: Partial<VideoShot>) => patchProject(item => ({
    ...item, shots: item.shots.map(candidate => candidate.id === shot.id ? { ...candidate, ...change } : candidate),
  }));
  const jobIndex = useMemo(() => {
    const byShot = new Map<string, VideoJob[]>();
    const byId = new Map<string, VideoJob>();
    for (const job of jobs) {
      byId.set(job.id, job);
      if (job.shot) {
        const found = byShot.get(job.shot) ?? [];
        found.push(job);
        byShot.set(job.shot, found);
      }
    }
    return { byShot, byId };
  }, [jobs]);
  const versionOf = (item: VideoShot) => {
    const chosen = item.version ? jobIndex.byId.get(item.version) : undefined;
    return chosen?.url ? chosen : (jobIndex.byShot.get(item.id) ?? []).filter(job => job.url).at(-1);
  };
  const version = versionOf(shot);
  const ownJobs = jobIndex.byShot.get(shot.id) ?? [];
  const originalVersion = shot.sourceVersion ? jobIndex.byId.get(shot.sourceVersion) : undefined;
  const candidates = originalVersion ? [...ownJobs, originalVersion] : ownJobs;
  const job = ownJobs.find(isVideoActive) ?? ownJobs[0];
  const unknown = execution === 'live' && ownJobs.some(item => item.mode === 'live' && item.status === 'outcome_unknown');
  const exportJob = jobs.find(item => item.action === 'export');
  const currentTicket = draft.tickets.find(ticket => ticket.body.project === project.id &&
    (ticket.action === 'generate' ? ticket.body.shot === shot.id : dialog === 'export'));
  const submitting = Boolean(currentTicket && busyIds.has(currentTicket.body.id));
  const clip = version ? previewClip(shot, version) : undefined;
  const current = sequence?.clips[sequence.index]?.job ?? (!showComposition ? version : undefined);
  const roles = VIDEO_ROLES[shot.input];
  const assetInput = shot.input === 'text' && availableInputs.includes('first') ? 'first' : shot.input;
  const bindableRoles = availableInputs.includes(assetInput) ? VIDEO_ROLES[assetInput] : [];
  const previewDropRole = bindableRoles[0];
  const currentAsset = project.assets.find(item => item.url === shot.refs[roles[0]]);
  const previousShot = project.shots[shotIndex - 1];
  const previous = previousShot ? versionOf(previousShot) : undefined;
  const missing = roles.find(role => !shot.refs[role]);
  const composed = videoPrompt(project, shot);
  const promptReferences = useMemo(() => project.assets.map(asset => ({ id: asset.id, name: asset.name,
    dataUrl: videoThumbnail(asset.url), width: asset.width ?? 0, height: asset.height ?? 0 })), [project.assets]);
  const composerNotice = composerState?.shot === shot.id ? composerState : undefined;
  const replaceBlank = project.shots.length === 1 && shot.name === '镜头 1' && !shot.prompt.trim() && !Object.keys(shot.refs).length &&
    !shot.version && !shot.sourceVersion && !candidates.length && !currentTicket;
  const shotCapacity = config.max_shots - project.shots.length + Number(replaceBlank);
  const blocked = !config.ready ? '本机视频处理服务待就绪。' :
    execution === 'live' && !config.live_allowed ? '当前入口未启用真实视频生成。' :
    execution === 'live' && !config.live_tools ? '真实 API 需要 FFmpeg 和 FFprobe。' :
    model.enabled === false ? '管理员已暂停此模型，请选择其他模型。' :
    execution === 'live' && !model.live_available ? '请在项目 .env 配置当前渠道的 API Key，然后刷新。' :
    !availableInputs.includes(shot.input) ? '请选择这个渠道支持的输入方式。' :
    !availableRatios.includes(shot.ratio) ? '请重新选择已开放的画幅。' :
    shot.duration > model.max_seconds ? '请重新选择已开放的时长。' :
    shot.draft && !draftAllowed ? '当前模型已关闭 480p，请取消 Draft 并选择已开放的画质。' :
    !model.resolutions.includes(shot.resolution) ? '请选择这个渠道支持的画质。' :
    unknown ? '该镜头有付费任务待确认，请核对供应商记录。' :
    !instructionsOnly(shot.prompt) ? '填写镜头描述后可以生成。' : composed.unbound ? '请将描述中引用的素材绑定到当前镜头，或移除对应引用。' :
    composed.text.length > VIDEO_PROMPT_LIMIT ? '镜头描述超过 6000 字符。' : missing ? '请添加' + ROLE_LABELS[missing] + '。' : '';
  const close = () => { setDialog(undefined); setPaid(undefined); };

  useEffect(() => () => { quoteRequest.current?.controller.abort(); }, []);
  useLayoutEffect(() => {
    const previous = priorShotPositions.current;
    priorShotPositions.current = undefined;
    if (!previous || !shotRail.current) return;
    const cards = Array.from(shotRail.current.querySelectorAll<HTMLButtonElement>('[data-shot]'));
    const easing = getComputedStyle(shotRail.current).getPropertyValue('--ease-out').trim() || 'ease-out';
    for (const card of cards) for (const animation of card.getAnimations()) animation.cancel();
    const shifts = cards.map(card => ({ card, offset: (previous.get(card.dataset.shot!) ?? 0) - card.getBoundingClientRect().left }));
    for (const { card, offset } of shifts) if (offset) card.animate([{ transform: `translateX(${offset}px)` }, { transform: 'translateX(0)' }], { duration: 200, easing });
  }, [project.shots]);
  useEffect(() => {
    if (quoteRequest.current && quoteRequest.current.shot !== shot) {
      quoteRequest.current.controller.abort();
      quoteRequest.current = null;
      setQuoting(false);
    }
  }, [shot]);

  useEffect(() => {
    if (!ready || !incoming || currentImport.current === incoming.key) return;
    currentImport.current = incoming.key;
    void setDraft(value => {
      const target = value.quick.shots[0];
      return { ...value, mode: 'quick', quick: { ...value.quick, assets: withAsset(value.quick, incoming.asset),
        shots: [{ ...target, input: 'first', refs: { ...target.refs, first: incoming.asset.url } }] } };
    });
    setShowComposition(true);
    consumeIncoming(incoming.key);
  }, [ready, incoming, setDraft, consumeIncoming]);

  useEffect(() => {
    const checked = draft.tickets.filter(ticket => jobIndex.byId.has(ticket.body.id));
    if (!checked.length) return;
    if (checked.some(ticket => ticket.action === 'generate' && ticket.body.shot === shot.id)) {
      setPanel('versions');
      setShowComposition(false);
    }
    setProblem(value => value.startsWith('任务状态待确认') ? '' : value);
    void setDraft(value => ({ ...value, tickets: value.tickets.filter(ticket => !jobIndex.byId.has(ticket.body.id)) }));
  }, [draft.tickets, jobIndex, setDraft, shot.id]);

  function stopPlayback() {
    player.current?.pause();
    setSequence(undefined);
  }

  function openShot(id: string) {
    stopPlayback();
    setPanel('edit');
    setShowComposition(false);
    patchProject(item => ({ ...item, selected: id }));
  }

  function chooseMode(mode: 'quick' | 'board') {
    stopPlayback();
    close();
    setPanel('edit');
    setShowComposition(false);
    setMessage('');
    setProblem('');
    void setDraft(value => ({ ...value, mode }));
  }

  function bindAsset(asset: WorkImage, role: VideoRole | 'assets') {
    stopPlayback();
    setShowComposition(true);
    patchProject(item => ({ ...item, assets: withAsset(item, asset), shots: item.shots.map(candidate => {
      if (candidate.id !== shot.id) return candidate;
      if (role === 'assets') return attachToVacancy(candidate, asset.url, availableInputs);
      if (!bindableRoles.includes(role)) return candidate;
      return { ...candidate, input: assetInput, refs: { ...candidate.refs, [role]: asset.url } };
    }) }));
    close();
  }

  function hoverAsset(event: DragEvent, target: 'preview' | VideoRole) {
    if (target === 'preview' ? !previewDropRole : !bindableRoles.includes(target)) return;
    if (!dragAsset || !event.dataTransfer.types.includes(referenceDragType)) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setAssetTarget(target);
  }

  function leaveAsset(event: DragEvent) {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setAssetTarget(undefined);
  }

  function dropAsset(event: DragEvent, role?: VideoRole) {
    if (!role || !bindableRoles.includes(role) || !dragAsset || event.dataTransfer.getData(referenceDragType) !== dragAsset) return;
    const asset = project.assets.find(item => item.id === dragAsset);
    if (!asset) return;
    event.preventDefault(); event.stopPropagation();
    setDragAsset(undefined); setAssetTarget(undefined);
    bindAsset(asset, role);
    setMessage(`已将「${asset.name}」设为${ROLE_LABELS[role]}。`);
  }

  function mentionAsset(id: string) {
    const asset = project.assets.find(item => item.id === id);
    if (!asset) return false;
    const next = attachToVacancy(shot, asset.url, availableInputs);
    if (!VIDEO_ROLES[next.input].some(role => next.refs[role] === asset.url)) {
      setComposerState({ shot: shot.id, message: bindableRoles.length ? '当前素材位置已满，可在生成设置里更换素材。' : '当前输入方式无法引用图片，请检查生成设置。' });
      return false;
    }
    if (next !== shot) {
      stopPlayback(); setShowComposition(true);
      patchShot({ input: next.input, refs: next.refs });
    }
    setComposerState(undefined);
    return true;
  }

  async function importImages(files: File[]) {
    if (composerNotice?.busy || !files.length) return;
    setComposerState({ shot: shot.id, message: '正在添加图片…', busy: true });
    const imported: WorkImage[] = [];
    const errors: string[] = [];
    stopPlayback(); setShowComposition(true);
    for (const file of files.slice(0, 8)) {
      try { imported.push(await uploadImage(file)); }
      catch (error) { errors.push(errorMessage(error)); }
    }
    if (imported.length) patchProject(item => {
      let updated = item;
      for (const asset of imported) updated = { ...updated, assets: withAsset(updated, asset) };
      return { ...updated, shots: updated.shots.map(candidate => candidate.id === shot.id
        ? imported.reduce((value, asset) => attachToVacancy(value, asset.url, availableInputs), candidate) : candidate) };
    });
    const detail = [imported.length ? `已添加 ${imported.length} 张图片，可输入 @ 选用。` : '',
      files.length > 8 ? '一次最多添加 8 张。' : '', errors[0]].filter(Boolean).join(' ');
    setComposerState(state => state?.shot === shot.id ? { shot: shot.id, message: detail } : state);
  }

  function editSettings(change: Partial<VideoShot>) {
    stopPlayback();
    if (change.ratio || change.input) setShowComposition(true);
    patchShot(change);
  }

  function appendShots(items: Pick<VideoShot, 'name' | 'prompt'>[], fromTemplate = false) {
    if (!items.length || items.length > (fromTemplate ? shotCapacity : config.max_shots - project.shots.length)) return;
    const added = items.map(item => makeShot(item.name, project.ratio, {
      prompt: item.prompt, model: shot.model, resolution: shot.resolution, duration: shot.duration, draft: shot.draft,
      ratio: shot.ratio, input: shot.input, audio: shot.audio, refs: shot.refs,
    }));
    stopPlayback();
    setPanel('edit');
    setShowComposition(false);
    patchProject(value => ({ ...value, selected: added[0].id, shots: fromTemplate && replaceBlank ? added : [...value.shots, ...added] }));
    close();
  }

  function useSample() {
    const asset = { url: config.sample, name: '水彩套装示例' };
    if (!replaceBlank) { bindAsset(asset, 'assets'); return; }
    stopPlayback();
    setShowComposition(true);
    const examples = (board ? sampleShots : sampleShots.slice(0, 1)).map(item =>
      attachToVacancy(makeShot(item.name, shot.ratio, {
        prompt: item.prompt, model: shot.model, input: shot.input, resolution: shot.resolution,
        duration: shot.duration, audio: shot.audio, draft: shot.draft,
      }), asset.url, availableInputs));
    patchProject(item => ({ ...item, assets: withAsset(item, asset), shots: examples, selected: examples[0].id }));
  }

  function moveShot(id: string, index: number, animate = false) {
    const start = project.shots.findIndex(item => item.id === id);
    if (start < 0 || index === start || index < 0 || index >= project.shots.length) return;
    if (animate && shotRail.current && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      priorShotPositions.current = new Map(Array.from(shotRail.current.querySelectorAll<HTMLElement>('[data-shot]'))
        .map(card => [card.dataset.shot!, card.getBoundingClientRect().left]));
    }
    stopPlayback();
    const list = project.shots.slice();
    const [moved] = list.splice(start, 1);
    list.splice(index, 0, moved);
    patchProject(value => ({ ...value, shots: list }));
    setMessage(shortName(moved.name) + '已移到第 ' + (index + 1) + ' 镜。');
  }
  const reorder = (offset: number) => moveShot(shot.id, shotIndex + offset);

  function shotDropIndex(event: DragEvent<HTMLElement>, index: number, item: VideoShot) {
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientX >= rect.left + rect.width / 2;
    const position = index + Number(after);
    const start = project.shots.findIndex(candidate => candidate.id === draggingShot);
    return { id: item.id, after, index: position > start ? position - 1 : position };
  }

  function clearShotDrag() { setDraggingShot(undefined); setShotTarget(undefined); }

  function sendToStoryboard() {
    if (!version || boardProject.shots.length >= config.max_shots) return;
    const imported = { ...shot, id: createId(), name: '视频片段', sourceVersion: version.id, version: version.id };
    stopPlayback();
    setPanel('edit');
    setShowComposition(false);
    void setDraft(value => ({ ...value, mode: 'board', projects: value.projects.map(item => {
      if (item.id !== boardProject.id) return item;
      const blank = item.shots.length === 1 && !item.shots[0].prompt.trim() && !Object.keys(item.shots[0].refs).length;
      const assets = [...item.assets, ...project.assets.filter(asset => !item.assets.some(old => old.url === asset.url))];
      const transfer = { ...imported, prompt: bindVideoPrompt({ ...item, assets }, imported, composed.text) };
      return { ...item, selected: transfer.id, shots: blank ? [transfer] : [...item.shots, transfer], assets };
    }) }));
  }

  async function submit(ticket: VideoTicket, recover = false) {
    const lock = ticket.action === 'generate' ? ticket.body.shot : ticket.body.project;
    if (submissions.current.has(lock)) return;
    submissions.current.add(lock);
    setBusyIds(ids => new Set(ids).add(ticket.body.id));
    setProblem('');
    setMessage('');
    try {
      if (!recover) {
        const saved = await setDraft(value => ({ ...value, tickets: [...value.tickets, ticket] }));
        if (!saved) throw Object.assign(new Error('提交编号尚未存入浏览器，请重试。'), { status: 400 });
      } else {
        try {
          await videoRequest<VideoJob>('jobs/' + ticket.body.id);
          refreshJobs();
          return;
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
        }
      }
      await videoRequest<VideoJob>(ticket.action, ticket.body);
      setShowComposition(false);
      if (ticket.action === 'generate') setPanel('versions');
      refreshJobs();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status && status < 500) {
        void setDraft(value => ({ ...value, tickets: value.tickets.filter(item => item.body.id !== ticket.body.id) }));
        setProblem(errorMessage(error));
      } else {
        setProblem('任务状态待确认。恢复连接后可按原编号核对。');
      }
      refreshJobs();
    } finally {
      submissions.current.delete(lock);
      setBusyIds(ids => { const next = new Set(ids); next.delete(ticket.body.id); return next; });
    }
  }

  async function submitOrQuote(ticket: ReturnType<typeof renderTicket>) {
    if (ticket.body.mode === 'local') { await submit(ticket); return; }
    if (quoteRequest.current) return;
    const pending = { controller: new AbortController(), shot };
    quoteRequest.current = pending;
    setQuoting(true);
    setProblem('');
    try {
      const estimate = await videoRequest<VideoQuote>('quote', ticket.body, pending.controller.signal);
      if (quoteRequest.current !== pending) return;
      setPaid({ ticket, estimate });
      setDialog('paid');
    } catch (error) {
      if (!pending.controller.signal.aborted) setProblem(errorMessage(error));
    } finally {
      if (quoteRequest.current === pending) { quoteRequest.current = null; setQuoting(false); }
    }
  }

  async function removeVideo(job: VideoJob) {
    setHideBusy(true);
    setHideError('');
    try {
      await authRequest('tasks/hide', { task_id: job.id });
      setVideoToHide(undefined);
      stopPlayback();
      refreshJobs();
    } catch (error) { setHideError(errorMessage(error)); }
    finally { setHideBusy(false); }
  }

  function requestHide(item: VideoJob) {
    setHideError('');
    setVideoToHide(item);
  }

  function returnToShot(source: VideoProject, origin: VideoShot) {
    stopPlayback(); setOpenRecord(undefined); setShowComposition(false); setPanel('versions');
    void setDraft(value => source.id === value.quick.id
      ? { ...value, mode: 'quick', quick: { ...value.quick, selected: origin.id } }
      : { ...value, mode: 'board', selected: source.id, projects: value.projects.map(item => item.id === source.id
        ? { ...item, selected: origin.id } : item) });
  }

  const playable = project.shots.flatMap(item => {
    const selected = versionOf(item);
    return selected ? [previewClip(item, selected)] : [];
  });
  const total = playable.reduce((sum, item) => sum + item.end - item.start, 0);
  const renderPending = currentTicket?.action === 'generate';
  const exportPending = draft.tickets.find(ticket => ticket.action === 'export' && ticket.body.project === project.id);
  const exportBlocked = !config.ready || playable.length !== project.shots.length || total > 120 || Boolean(exportJob && isVideoActive(exportJob));
  const generationActive = submitting || (job && isVideoActive(job));
  const generationState = submitting ? statusLabel.submitting : job ? statusLabel[job.status] : undefined;
  const sequenceClip = sequence?.clips[sequence.index];
  const [cropWidth, cropHeight] = shot.ratio.split(':').map(Number);
  const mediaStyle = { '--video-crop': cropWidth / cropHeight } as CSSProperties;
  const submitDisabled = Boolean(quoting || submitting || composerNotice?.busy || (!renderPending && (blocked || (job && isVideoActive(job)))));

  function requestGeneration(prompt = shot.prompt) {
    if (submitDisabled) return;
    stopPlayback();
    if (renderPending) void submit(currentTicket, true);
    else void submitOrQuote(renderTicket(project, { ...shot, prompt }, execution));
  }

  if (!ready) return <main className="video-workspace" aria-busy="true"><div className="video-loading">正在恢复视频草稿…</div></main>;

  async function deleteProject() {
    setProjectDelete({ busy: true });
    try {
      const latest = await videoRequest<VideoJob[]>('jobs?project=' + project.id);
      if (latest.some(isVideoActive) || draft.tickets.some(ticket => ticket.body.project === project.id)) {
        setProjectDelete({ busy: false, error: '这个项目还有任务在处理或等待核对。请在记录同步后再删除。' });
        return;
      }
      const removed = await setDraft(old => {
        const index = old.projects.findIndex(item => item.id === project.id);
        const projects = old.projects.filter(item => item.id !== project.id);
        if (!projects.length) projects.push(makeProject('未命名短片', config.models));
        return { ...old, projects, selected: projects[Math.min(Math.max(0, index), projects.length - 1)].id };
      });
      if (!removed) {
        await setDraft(old => ({ ...old, projects: draft.projects, selected: project.id }));
        setProjectDelete({ busy: false, error: '浏览器暂未保存这次删除，请重试。' });
        return;
      }
      stopPlayback(); setShowComposition(false); setPanel('edit'); setProblem('');
      setMessage(`已删除「${project.name.trim() || '未命名短片'}」`);
      setProjectDelete({ busy: false }); close();
    } catch {
      setProjectDelete({ busy: false, error: '暂时无法核对项目任务，请刷新后重试。' });
    }
  }

  return <main className="video-workspace">
    <div className="video-workspace-head">
      <h1>视频创作</h1>
      <GlassTabs className="segmented video-mode" role="group" aria-label="视频创作方式" onKeyDown={videoSegmentKeys}>
        <button aria-pressed={!board} className={!board ? 'selected' : ''} onClick={() => chooseMode('quick')}><Icon name="video" size={16}/>快速生视频</button>
        <button aria-pressed={board} className={board ? 'selected' : ''} onClick={() => chooseMode('board')}><Icon name="arrange" size={16}/>分镜工作台</button>
      </GlassTabs>
      <div className="video-head-actions">
        {board && <><GlassSelect label="分镜项目" value={project.id} options={draft.projects.map(item => ({ value: item.id, label: item.name || '未命名短片' }))}
          onChange={id => { stopPlayback(); setShowComposition(false); setPanel('edit'); void setDraft(old => ({ ...old, selected: id })); }}/>
          <button className="icon-button" aria-label="新建分镜项目" title="新建分镜项目" disabled={draft.projects.length >= 20} onClick={() => {
            const item = makeProject('短片 ' + (draft.projects.length + 1), config.models);
            stopPlayback(); setPanel('edit'); setShowComposition(false);
            void setDraft(old => ({ ...old, selected: item.id, projects: [...old.projects, item] }));
          }}><Icon name="plus" size={17}/></button>
          <button className="icon-button" aria-label="删除分镜项目" title="删除当前分镜项目" onClick={() => {
            setProjectDelete({ busy: false }); setDialog('delete-project');
          }}><Icon name="close" size={16}/></button></>}
      </div>
    </div>
    {board && <div className="video-project-bar"><label>项目名称<input maxLength={60} value={project.name} onChange={event => patchProject(item => ({ ...item, name: event.target.value }))}/></label>
      <GlassSelect label="成片画幅" value={project.ratio} options={options(config.ratios)} onChange={ratio => patchProject(item => ({ ...item, ratio }))}/>
      <button className="quiet-button" onClick={() => downloadStoryboard(project, versionOf)}><Icon name="download" size={16}/>分镜表</button>
      <button className="quiet-button" onClick={() => setDialog('export')}><Icon name="download" size={16}/>导出成片</button>
    </div>}
    <div className="video-grid">
      <aside className="video-surface video-library" aria-label="视频素材与创作记录">
        <header>
          <GlassTabs className="segmented video-sidebar-tabs" role="tablist" aria-label="视频侧栏" onKeyDown={videoSegmentKeys}>
            <button id={sidebarId + '-assets'} role="tab" aria-selected={sidebar === 'assets'} tabIndex={sidebar === 'assets' ? 0 : -1}
              onClick={() => setSidebar('assets')}>素材</button>
            <button id={sidebarId + '-history'} role="tab" aria-selected={sidebar === 'history'} tabIndex={sidebar === 'history' ? 0 : -1}
              onClick={() => setSidebar('history')}>创作记录</button>
          </GlassTabs>
          {sidebar === 'assets' ? <button className="icon-button" aria-label="添加素材" title="添加素材" onClick={() => setDialog('assets')}><Icon name="plus" size={16}/></button>
            : <button className="icon-button" aria-label="刷新创作记录" title="刷新创作记录" onClick={history.refreshJobs} disabled={history.loading}><Icon name="refresh" size={16}/></button>}
        </header>
        <div role="tabpanel" aria-labelledby={sidebarId + '-assets'} hidden={sidebar !== 'assets'}>
        {project.assets.length ? <div className="video-library-list">{project.assets.map(asset => <button key={asset.url} className="video-asset-card"
          draggable data-dragging={dragAsset === asset.id || undefined} title={`拖到预览、素材位或镜头描述 · ${asset.name}`}
          onDragStart={event => {
            event.dataTransfer.effectAllowed = 'copy'; event.dataTransfer.setData(referenceDragType, asset.id); setDragAsset(asset.id);
          }} onDragEnd={() => { setDragAsset(undefined); setAssetTarget(undefined); }}
          aria-pressed={asset.url === currentAsset?.url} onClick={() => bindAsset(asset, 'assets')}>
          <img src={videoThumbnail(asset.url)} alt="" draggable={false} width={210} height={118} decoding="async" loading="lazy"/><span title={asset.name}>{asset.name}</span>
        </button>)}</div> : <div className="video-library-empty">
          <button className="quiet-button" onClick={() => setDialog('assets')}>选择 Studio 作品</button>
          <button className="quiet-button" onClick={useSample}>使用商品示例</button>
        </div>}
        {board && previous?.tail && bindableRoles.includes('first') && <button className="quiet-button video-use-tail" onClick={() => bindAsset({ url: previous.tail!, name: '上一镜尾帧', width: previous.width, height: previous.height }, 'first')}>使用上一镜尾帧</button>}
        </div>
        <div role="tabpanel" aria-labelledby={sidebarId + '-history'} hidden={sidebar !== 'history'}>
          {sidebar === 'history' && <div className="video-history" aria-busy={history.loading}>
            <GlassSelect label="记录范围" value={historyScope} options={[{ value: 'all', label: '全部记录' }, { value: 'project', label: '当前项目' }]}
              onChange={value => { setHistoryScope(value === 'project' ? 'project' : 'all'); setHistoryPage(undefined); }}/>
            {history.loading && <p className="panel-note" role="status">正在读取记录…</p>}
            {history.error && <p className="panel-note" role="alert">读取失败，请刷新后重试。</p>}
            {!records.length && !history.loading && !history.error && <p className="panel-note" role="status">{historyScope === 'project' ? '当前项目还没有视频记录。' : '还没有视频记录。'}</p>}
            {records.length > 0 && <ul className="video-history-list">{records.map(item => {
              const title = recordTitle(item);
              return <li key={item.id}>
                <button className="video-history-item" aria-label={'查看记录：' + title} onClick={() => { stopPlayback(); setOpenRecord(item); }}>
                  {item.poster ? <img src={item.poster} alt="" width={50} height={34} loading="lazy" decoding="async"/> : <span className="video-history-icon"><Icon name="video" size={15}/></span>}
                  <span><strong title={title}>{title}</strong><small>{statusLabel[item.status]} · <time dateTime={new Date(item.created_at * 1000).toISOString()}>{videoDate.format(item.created_at * 1000)}</time></small></span>
                </button>
                {item.url && <a className="icon-button" href={item.download_url ?? item.url} download={title + '.mp4'} title="下载视频" aria-label={'下载视频：' + title}><Icon name="download" size={14}/></a>}
                {!isVideoActive(item) && item.status !== 'outcome_unknown' && <button className="icon-button" title="移除记录" aria-label={'移除记录：' + title} onClick={() => requestHide(item)}><Icon name="close" size={14}/></button>}
              </li>;
            })}</ul>}
            {(history.next || cursors.length > 0) && <nav className="video-history-pages" aria-label="视频记录分页">
              <button className="quiet-button" disabled={!cursors.length || history.loading} onClick={() => setHistoryPage({ scope, cursors: cursors.slice(0, -1) })}>上一页</button>
              <button className="quiet-button" disabled={!history.next || history.loading} onClick={() => { if (history.next) setHistoryPage({ scope, cursors: [...cursors, history.next] }); }}>下一页</button>
            </nav>}
          </div>}
        </div>
      </aside>

      <div className="video-center">
      <section className="video-surface video-viewer" aria-labelledby="video-viewer-title">
        <header><h2 id="video-viewer-title">{board ? '镜头预览' : '视频预览'}</h2><div className="video-action-row">
          {board && <button className="quiet-button" disabled={!playable.length} onClick={() => {
            if (sequence) stopPlayback();
            else setSequence({ clips: playable, index: 0 });
          }}><Icon name={sequence ? 'stop' : 'video'} size={15}/>{sequence ? '停止连播' : '连播样片'}</button>}
          {current?.url && <a className="icon-button" href={current.download_url ?? current.url} download={shortName(shot.name) + '.mp4'} aria-label="下载当前片段" title="下载当前片段"><Icon name="download" size={17}/></a>}
        </div></header>
        <div className="video-stage" onDragOver={event => hoverAsset(event, 'preview')} onDragLeave={leaveAsset} onDrop={event => dropAsset(event, previewDropRole)}>
          {current?.url ? <video ref={player} key={current.id + (sequence ? ':' + sequence.index : '')} src={current.url} poster={current.poster}
            width={current.width ?? 1280} height={current.height ?? 720} controls playsInline
            muted={Boolean(sequence?.clips.every(item => !item.job.audio))} preload="metadata" aria-label={current.mode === 'live' ? '模型生成视频' : '本地样片'}
            onError={() => setProblem('样片暂不可播放，请刷新记录。')}
            onLoadedMetadata={event => {
              if (!sequenceClip) return;
              const video = event.currentTarget;
              video.currentTime = sequenceClip.start;
              void video.play().catch(() => setProblem('请点击播放器上的播放按钮继续。'));
            }}
            onTimeUpdate={event => {
              if (sequence && sequenceClip && event.currentTarget.currentTime >= sequenceClip.end - .035) {
                const index = sequence.index;
                setSequence(value => value?.index === index ? value.index + 1 < value.clips.length ? { ...value, index: index + 1 } : undefined : value);
              }
            }}
            onEnded={() => { if (sequence) { const index = sequence.index; setSequence(value => value?.index === index ?
              index + 1 < value.clips.length ? { ...value, index: index + 1 } : undefined : value); } }}/>
            : currentAsset ? <div className="video-crop" style={mediaStyle}><img src={videoThumbnail(currentAsset.url)} alt="当前镜头构图预览" width={currentAsset.width ?? 1280} height={currentAsset.height ?? 720} decoding="async"/></div>
              : <div className="video-empty-stage"><Icon name="video" size={38}/><p>{generationActive ? '生成完成后可在这里播放' : shot.input === 'text' ? '提交后在这里播放样片' : '添加商品图，预览镜头构图'}</p>
                {!generationActive && shot.input !== 'text' && <button className="quiet-button" onClick={() => setDialog('assets')}>添加参考图</button>}</div>}
          {assetTarget === 'preview' && <div className="video-asset-drop" aria-hidden="true"><Icon name="image" size={21}/>
            {shot.refs[previewDropRole] && shot.input !== 'text' ? '松开更换' : '松开设为'}{ROLE_LABELS[previewDropRole]}</div>}
        </div>
        <footer>
          <span>{sequence ? '连播 ' + (sequence.index + 1) + ' / ' + sequence.clips.length : board ? shortName(shot.name) : '单段视频'}</span>
          <div className="video-viewer-state">
            <span role="status">{generationActive || job?.status === 'outcome_unknown' || job?.status === 'failed' ? generationState :
              current?.url ? (current.mode === 'live' ? '模型生成' : '本地样片') + ' · ' + (current.width ?? '—') + ' × ' + (current.height ?? '—') +
                ' · ' + current.duration + ' 秒 · ' + (current.audio ? '有声' : '无声') : currentAsset ? shot.ratio + ' · 构图预览' : execution === 'live' ? '真实 API' : '本地模拟'}</span>
            {generationActive && <GenerationMeter key={`${job?.id ?? currentTicket?.body.id}:${generationState}`} label="视频生成进度"/>}
          </div>
        </footer>
      </section>

      <section className="video-surface video-composer" aria-labelledby="video-composer-title">
        <header><h2 id="video-composer-title">镜头描述</h2><div className="video-action-row">
          {shot.prompt && <small className="video-prompt-count">{shot.prompt.length} / {VIDEO_PROMPT_LIMIT}</small>}
          <button className="quiet-button" onClick={() => setDialog('templates')}>提示词模板</button>
          <button className="quiet-button" disabled={!instructionsOnly(shot.prompt) || composed.unbound} onClick={() => setDialog('prompt')}>预览提示词</button>
        </div></header>
        <div className="video-composer-input">
          <PromptEditor key={shot.id} label="镜头描述" value={shot.prompt} references={promptReferences} maxLength={VIDEO_PROMPT_LIMIT}
            placeholder="写下镜头动作、运镜和结束画面。可粘贴或拖入图片，输入 @ 选用素材。"
            change={prompt => { patchShot({ prompt }); if (!composerNotice?.busy) setComposerState(undefined); }}
            submit={requestGeneration} onReferencePick={mentionAsset} onImageFiles={files => void importImages(files)}
            onLimit={() => setComposerState({ shot: shot.id, message: '镜头描述最多 6000 字符。' })}/>
        </div>
        {composerNotice?.message && <p className="video-composer-notice" role="status">{composerNotice.message}</p>}
        <footer className="video-submit">
          <div>
            <button className="quiet-button" onClick={() => setDialog('assets')}><Icon name="image" size={15}/>添加图片</button>
            <p className="panel-note" role="status">{renderPending ? '提交编号已保存。' : job && isVideoActive(job) ? statusLabel[job.status] : blocked}</p>
          </div>
          <button className="primary-button" disabled={submitDisabled} onClick={() => requestGeneration()} title={execution === 'live' ? '查看报价 · Ctrl / ⌘ + Enter' : undefined}>
            <Icon name="spark" size={16}/>{quoting ? '正在核算…' : submitting ? '正在提交…' : renderPending ? '核对原任务' :
              job && isVideoActive(job) ? statusLabel[job.status] : execution === 'live' ? '查看报价' : '生成本地样片'}</button>
        </footer>
      </section>
      </div>

      <aside className="video-surface video-inspector" aria-labelledby="video-settings-title">
        <header><h2 id="video-settings-title">{board ? '镜头设置' : '生成设置'}</h2>
          <GlassTabs className="segmented video-inspector-tabs" role="group" aria-label="镜头面板" onKeyDown={videoSegmentKeys}>
            <button aria-pressed={panel === 'edit'} className={panel === 'edit' ? 'selected' : ''} onClick={() => setPanel('edit')}>设置</button>
            <button aria-pressed={panel === 'versions'} className={panel === 'versions' ? 'selected' : ''} onClick={() => setPanel('versions')}>候选 {candidates.length}</button>
          </GlassTabs>
        </header>
        {panel === 'edit' ? <div className="video-fields">
          {board && <label className="video-inline-label">镜头名称<input value={shot.name} maxLength={48} onChange={event => patchShot({ name: event.target.value })}/></label>}
          <div className="video-fields-two">
            <GlassSelect label="模型" value={shot.model} options={config.models.filter(item => item.enabled !== false || item.id === shot.model)
              .map(item => ({ value: item.id, label: item.label + (item.enabled === false ? ' · 已暂停' : '') }))} onChange={id => {
              const next = config.models.find(item => item.id === id);
              if (next && next.enabled !== false) editSettings(updateModel(shot, next));
            }}/>
            <GlassSelect label="输入方式" value={availableInputs.includes(shot.input) ? shot.input : ''} options={
              [...(availableInputs.includes(shot.input) ? [] : [{ value: '', label: '选择输入方式' }]),
                ...availableInputs.map(value => ({ value, label: VIDEO_INPUTS[value] }))]
            } onChange={value => { if (value) editSettings({ input: value as VideoInput }); }}/>
          </div>
          {roles.length > 0 && <div className="video-ref-slots">{roles.map(role => {
            const asset = project.assets.find(item => item.url === shot.refs[role]);
            return <button className="quiet-button" key={role} aria-label={(asset ? '更换' : '添加') + ROLE_LABELS[role]} onClick={() => setDialog(role)}
              data-drop-active={assetTarget === role || undefined} onDragOver={event => hoverAsset(event, role)} onDragLeave={leaveAsset} onDrop={event => dropAsset(event, role)}>
              {asset ? <img src={videoThumbnail(asset.url)} alt="" width={38} height={27} decoding="async"/> : <Icon name="image" size={17}/>}<span><strong>{ROLE_LABELS[role]}</strong><small>{asset?.name ?? '选择素材'}</small></span></button>;
          })}</div>}
          <div className="video-fields-three">
            <GlassSelect label="时长" value={String(shot.duration)} options={[
              ...(shot.duration > model.max_seconds ? [{ value: String(shot.duration), label: `${shot.duration} 秒 · 超出上限` }] : []),
              ...Array.from({ length: model.max_seconds - 3 }, (_, index) => ({ value: String(index + 4), label: (index + 4) + ' 秒' })),
            ]} onChange={value => editSettings({ duration: Number(value) })}/>
            <GlassSelect label="画幅" value={shot.ratio} options={[
              ...(!availableRatios.includes(shot.ratio) ? [{value:shot.ratio,label:shot.ratio+' · 未开放'}] : []), ...options(availableRatios),
            ]} onChange={ratio => editSettings({ ratio })}/>
            <GlassSelect label="画质设定" value={shot.resolution} options={[
              ...(!model.resolutions.includes(shot.resolution) ? [{value:shot.resolution,label:shot.resolution+' · 未开放'}] : []),
              ...options(shot.draft && draftAllowed ? ['480p'] : model.resolutions),
            ]} disabled={shot.draft} onChange={resolution => editSettings({ resolution })}/>
          </div>
          <label className="video-option"><span>声音设定</span><input type="checkbox" checked={shot.audio} onChange={event => editSettings({ audio: event.target.checked })}/></label>
          {(draftAllowed || shot.draft) && <label className="video-option"><span>Draft 样片设定</span><input type="checkbox" checked={shot.draft} onChange={event => editSettings({
            draft: event.target.checked, resolution: event.target.checked ? '480p' : model.default_resolution,
          })}/></label>}
        </div> : <div className="video-versions">
          {!candidates.length && <p className="panel-note">生成后在这里选用样片。</p>}
          {candidates.map((item, index) => <div className="video-version" key={item.id}>
            {item.poster ? <img src={item.poster} alt="" width={66} height={38} loading="lazy" decoding="async"/> : <div className="video-version-placeholder"><Icon name="video" size={17}/></div>}
            <div><strong>{item.id === shot.sourceVersion ? '导入片段' : (item.draft ? 'Draft ' : item.draft_source ? '定稿 ' : '样片 ') + (ownJobs.length - index)}</strong>
              <small>{item.mode === 'live' ? '真实 API · ' : ''}{statusLabel[item.status]}</small>
              {item.quote && <small>{item.usage_cost === undefined ? '预计 ' : '用量按刊例 '}{
                videoMoney(item.usage_cost ?? item.quote.amount, item.quote.currency)}</small>}
              {item.provider_task && <small title={item.provider_task}>上游 {item.provider_task}</small>}
              {item.error && <small className="video-job-error" title={item.error}>{item.error}</small>}
            </div>
            <div className="video-action-row">
              {item.url && <button className="quiet-button" disabled={item.id === version?.id && !showComposition} onClick={() => {
                stopPlayback(); patchShot({ version: item.id, trim: item.id === version?.id ? shot.trim : undefined }); setShowComposition(false);
              }}>{item.id === version?.id && !showComposition ? '已选用' : '选用'}</button>}
              {!isVideoActive(item) && item.status !== 'outcome_unknown' && <button className="icon-button" aria-label="移除视频记录" title="移除视频记录" onClick={() => requestHide(item)}><Icon name="close" size={16}/></button>}
            </div>
          </div>)}
          {board && clip && <TrimFields key={clip.id + ':' + clip.start + ':' + clip.end} clip={clip} change={trim => {
            stopPlayback(); patchShot({ trim }); setMessage('已更新片段使用范围。');
          }}/>}
          {version?.url && <div className="video-version-actions">
            {version.draft && version.shot === shot.id && (version.mode === 'live' || execution === 'local') && <button className="quiet-button"
              disabled={Boolean(!finalResolutions.length || !config.ready || renderPending || (job && isVideoActive(job)) || Date.now() / 1000 - version.created_at > 14 * 86400 ||
                (version.mode === 'live' && !finalModel?.live_available))}
              onClick={() => { setFinalResolution(finalResolutions[0]); setDialog('finalize'); }}>生成定稿样片</button>}
            {!board && <button className="quiet-button" disabled={boardProject.shots.length >= config.max_shots} onClick={sendToStoryboard}>送入分镜</button>}
            <button className="quiet-button" onClick={() => onCanvas({ url: version.url!, name: shortName(shot.name), width: version.width, height: version.height })}>添加到画布</button>
          </div>}
        </div>}
      </aside>
    </div>

    {board && <section className="video-surface video-storyboard" aria-labelledby="video-shots-title">
      <header><div className="video-action-row"><h2 id="video-shots-title">分镜</h2><span className="panel-note">{project.shots.length} 镜 · {playable.length} 镜有样片</span></div>
        <div className="video-action-row">
          <button className="icon-button" aria-label="前移镜头" title="前移镜头" disabled={shotIndex === 0} onClick={() => reorder(-1)}><Icon name="chevron" size={15} className="video-left"/></button>
          <button className="icon-button" aria-label="后移镜头" title="后移镜头" disabled={shotIndex === project.shots.length - 1} onClick={() => reorder(1)}><Icon name="chevron" size={15} className="video-right"/></button>
          <button className="icon-button" aria-label="移出镜头" title="移出镜头" disabled={project.shots.length < 2} onClick={() => setDialog('remove-shot')}><Icon name="close" size={16}/></button>
          <button className="quiet-button" onClick={() => setDialog('sequence-templates')}>分镜模板</button>
          <button className="quiet-button" disabled={project.shots.length >= config.max_shots} onClick={() => setDialog('script')}>拆分脚本</button>
          <button className="quiet-button" disabled={project.shots.length >= config.max_shots} onClick={() => appendShots([{name: '镜头 ' + (project.shots.length + 1), prompt: ''}])}><Icon name="plus" size={15}/>添加镜头</button>
        </div>
      </header>
      <div className="video-shot-list" ref={shotRail}>{project.shots.map((item, index) => {
        const selected = versionOf(item);
        const latest = jobIndex.byShot.get(item.id)?.[0];
        const poster = selected?.poster || item.refs[VIDEO_ROLES[item.input][0]];
        return <button className="video-asset-card" key={item.id} data-shot={item.id} draggable={project.shots.length > 1}
          data-dragging={draggingShot === item.id || undefined} title={`点击选择，拖动排序 · ${shortName(item.name)}`}
          data-drop-edge={shotTarget?.id === item.id ? shotTarget.after ? 'after' : 'before' : undefined}
          onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(shotDragType, item.id); setDraggingShot(item.id); }}
          onDragEnd={clearShotDrag}
          onDragOver={event => {
            if (!draggingShot || !event.dataTransfer.types.includes(shotDragType)) return;
            event.preventDefault(); event.dataTransfer.dropEffect = 'move';
            const target = shotDropIndex(event, index, item);
            setShotTarget(previous => previous?.id === target.id && previous.after === target.after ? previous : target);
          }} onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
              setShotTarget(target => target?.id === item.id ? undefined : target);
          }} onDrop={event => {
            const id = event.dataTransfer.getData(shotDragType);
            if (!draggingShot || id !== draggingShot) return;
            event.preventDefault(); moveShot(id, shotDropIndex(event, index, item).index, true); clearShotDrag();
          }} aria-pressed={shot.id === item.id} onClick={() => openShot(item.id)}>
          <span className="video-shot-image">{poster ? <img src={videoThumbnail(poster)} alt="" draggable={false} width={192} height={90} loading="lazy" decoding="async"/> : <Icon name="image" size={24}/>}
            <b>{String(index + 1).padStart(2, '0')}</b></span>
          <span><strong>{shortName(item.name)}</strong><small>{selected ? '有样片' : latest ? statusLabel[latest.status] : '待生成'} · {selected ? (previewClip(item, selected).end - previewClip(item, selected).start).toFixed(1) : item.duration} 秒</small></span>
        </button>;
      })}</div>
    </section>}
    <p className="video-sr" role="status">{message}</p>
    {(problem || draftError || historyError) && <div className="service-notice video-error" role="alert">{problem || draftError || historyError}
      {historyError && <button onClick={refreshJobs}>刷新视频记录</button>}</div>}

    {(dialog === 'assets' || dialog === 'first' || dialog === 'last' || dialog === 'reference') && <VideoAssetsDialog
      title={dialog === 'assets' ? '添加参考素材' : '设置' + ROLE_LABELS[dialog]} close={close}
      images={Array.from(new Map([...project.assets, ...artworks, { url: config.sample, name: '水彩套装示例' }].map(item => [item.url, item])).values())}
      onChoose={asset => bindAsset(asset, dialog)} onUpload={uploadImage}/>}
    {dialog === 'prompt' && <VideoPromptDialog shot={{ ...shot, prompt: composed.text }} close={close} apply={prompt => {
      patchShot({ prompt: bindVideoPrompt(project, shot, prompt) }); close();
    }}/>}
    {(dialog === 'templates' || dialog === 'sequence-templates') && <VideoTemplateDialog key={dialog} sequence={dialog === 'sequence-templates'}
      capacity={shotCapacity} close={close} apply={items => {
        if (dialog === 'sequence-templates') { appendShots(items, true); return; }
        const prompt = [shot.prompt.trim(), items[0].prompt].filter(Boolean).join('\n\n');
        if (prompt.length > VIDEO_PROMPT_LIMIT) setComposerState({ shot: shot.id, message: '当前描述已接近 6000 字符，请缩短后再插入模板。' });
        else patchShot({ prompt });
        close();
      }}/>}
    {dialog === 'script' && <VideoScriptDialog capacity={config.max_shots - project.shots.length} close={close} apply={appendShots}/>}
    {dialog === 'finalize' && version?.draft && <VideoDialog title="从 Draft 生成定稿样片" close={close}>
      <p className="panel-note">{version.mode === 'live' ? '沿用所选 Draft 的镜头和构图。定稿独立计费。' : '使用所选 Draft 的镜头和构图。模拟输出短边最高 720p，消耗 0 积分。'}</p>
      <GlassSelect label="定稿画质设定" value={finalResolution} options={options(finalResolutions)} onChange={setFinalResolution}/>
      <footer><button className="quiet-button" onClick={close}>取消</button><button className="primary-button" disabled={!finalResolutions.includes(finalResolution)} onClick={() => {
        const ticket = renderTicket(project, { ...shot, model: 'seedance', resolution: finalResolution, draft: false }, version.mode);
        ticket.body.draft_source = version.id;
        close();
        void submitOrQuote(ticket);
      }}>{version.mode === 'live' ? '查看定稿费用' : '确认生成定稿样片'}</button></footer>
    </VideoDialog>}
    {dialog === 'paid' && paid && <VideoDialog title="确认付费生成" close={close}>
      <p className="video-paid-amount">{videoMoney(paid.estimate.amount, paid.estimate.currency)} <span>预计费用</span></p>
      <p className="panel-note">{paid.estimate.provider} · {config.models.find(item => item.id === paid.ticket.body.model)?.label} · {paid.ticket.body.resolution}
        {!paid.ticket.body.draft_source && <> · {paid.ticket.body.duration} 秒 · {paid.ticket.body.ratio}</>}</p>
      <p className="panel-note">费用从供应商账户结算，以账单为准。{!paid.ticket.body.draft_source && '提示词和参考素材会发送给该供应商。'}</p>
      {paid.estimate.provider === 'APIMart' && !paid.ticket.body.draft_source && Object.keys(paid.ticket.body.refs).length > 0 &&
        <p className="panel-note">参考图会上传为保留 3 天的公开链接。超出账户免费额度时，APIMart 可能另收上传费。</p>}
      <footer><button className="quiet-button" data-autofocus onClick={close}>取消</button>
        <button className="primary-button" onClick={() => {
          const ticket = { ...paid.ticket, body: { ...paid.ticket.body, approved_quote: paid.estimate, confirm_paid: true } };
          close();
          void submit(ticket);
        }}>确认付费提交</button></footer>
    </VideoDialog>}
    {dialog === 'export' && <VideoDialog title="导出成片" close={close}>
      <p className="panel-note">{playable.length} / {project.shots.length} 镜可导出 · {total.toFixed(2)} 秒 · {project.ratio} · {playable.some(item => item.job.audio) ? '有声' : '无声'} MP4</p>
      {playable.length !== project.shots.length && <p className="panel-note">请为每个镜头选用一个样片。</p>}
      {total > 120 && <p className="panel-note">请将使用时长裁剪到 120 秒以内。</p>}
      {exportJob && <p role="status" className="panel-note">上次导出{statusLabel[exportJob.status]}{exportJob.error ? ' · ' + exportJob.error : ''}</p>}
      {problem && <p role="alert" className="video-error">{problem}</p>}
      <footer>{exportJob?.url && <a className="quiet-button" href={exportJob.url} download={(project.name || '短片') + '.mp4'}>下载上次导出</a>}
        <button className="primary-button" disabled={Boolean(exportPending ? busyIds.has(exportPending.body.id) : exportBlocked)} onClick={() => void submit(exportPending ?? {
          action: 'export', body: { id: createId(), project: project.id, ratio: project.ratio, clips: playable.map(({ id, start, end }) => ({ id, start, end })) },
        }, Boolean(exportPending))}>{exportPending ? '核对导出任务' : '合并并导出'}</button></footer>
    </VideoDialog>}
    {dialog === 'remove-shot' && <VideoDialog title="从分镜移出镜头？" close={close}>
      <p className="panel-note">「{shortName(shot.name)}」将从此分镜移出。</p>
      <footer><button className="quiet-button" data-autofocus onClick={close}>取消</button><button className="primary-button" onClick={() => {
        stopPlayback(); setPanel('edit'); setShowComposition(false);
        patchProject(item => {
          const shots = item.shots.filter(candidate => candidate.id !== shot.id);
          return { ...item, shots, selected: shots[Math.max(0, shotIndex - 1)].id };
        });
        close();
      }}>移出镜头</button></footer>
    </VideoDialog>}
    {dialog === 'delete-project' && <VideoDialog title="删除分镜项目？" close={() => { if (!projectDelete.busy) close(); }}>
      <p className="panel-note">「{project.name.trim() || '未命名短片'}」的分镜和项目设置将从当前浏览器删除。视频文件、任务记录和已经添加到画布的片段会保留。</p>
      {projectDelete.error && <p className="video-error" role="alert">{projectDelete.error}</p>}
      <footer><button className="quiet-button" data-autofocus disabled={projectDelete.busy} onClick={close}>取消</button>
        <button className="primary-button" disabled={projectDelete.busy} onClick={() => void deleteProject()}>{projectDelete.busy ? '正在核对…' : '删除项目'}</button></footer>
    </VideoDialog>}
    {inspectedRecord && <VideoDialog title={recordTitle(inspectedRecord)} close={() => setOpenRecord(undefined)}>
      {inspectedRecord.url && <video className="video-record-player" src={inspectedRecord.url} poster={inspectedRecord.poster}
        controls playsInline preload="metadata" aria-label="创作记录视频预览"/>}
      <p className="panel-note" role="status">{statusLabel[inspectedRecord.status]} · {videoDate.format(inspectedRecord.created_at * 1000)}
        {inspectedRecord.model && ` · ${config.models.find(model => model.id === inspectedRecord.model)?.label ?? inspectedRecord.model}`}</p>
      {inspectedRecord.prompt_excerpt && inspectedRecord.prompt_excerpt !== recordTitle(inspectedRecord) && <p className="video-record-prompt">{inspectedRecord.prompt_excerpt}</p>}
      {inspectedRecord.error && <p className="panel-note">{inspectedRecord.error}</p>}
      <footer>
        {recordProject && recordShot && <button className="quiet-button" onClick={() => returnToShot(recordProject, recordShot)}>回到镜头</button>}
        {inspectedRecord.url && <>
          <a className="quiet-button" href={inspectedRecord.download_url ?? inspectedRecord.url} download={recordTitle(inspectedRecord) + '.mp4'}>下载视频</a>
          <button className="quiet-button" onClick={() => onCanvas({ url: inspectedRecord.url!, name: recordTitle(inspectedRecord),
            width: inspectedRecord.width, height: inspectedRecord.height })}>添加到画布</button>
        </>}
      </footer>
    </VideoDialog>}
    {videoToHide && <VideoDialog title="移除视频记录？" close={() => { if (!hideBusy) setVideoToHide(undefined); }}>
      <p className="panel-note">记录将从你的创作视图隐藏，原文件保留在管理员审计中。</p>
      {hideError && <p role="alert" className="video-error">{hideError}</p>}
      <footer><button className="quiet-button" data-autofocus disabled={hideBusy} onClick={() => setVideoToHide(undefined)}>取消</button>
        <button className="primary-button" disabled={hideBusy} onClick={() => void removeVideo(videoToHide)}>{hideBusy ? '正在移除…' : '移除记录'}</button></footer>
    </VideoDialog>}
  </main>;
}

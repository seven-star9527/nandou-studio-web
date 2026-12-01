import { createId } from './id';
import { mentionParts, referenceToken } from './reference-mentions';
import { workRequest, type WorkImage } from './workbench-api';

export type VideoInput = 'text' | 'first' | 'frames' | 'reference';
export type VideoRole = 'first' | 'last' | 'reference';
export const VIDEO_INPUTS: Record<VideoInput, string> = { text: '纯文字', first: '首帧', frames: '首尾帧', reference: '图片参考' };
export const VIDEO_ROLES: Record<VideoInput, VideoRole[]> = { text: [], first: ['first'], frames: ['first', 'last'], reference: ['reference'] };
export const ROLE_LABELS: Record<VideoRole, string> = { first: '首帧', last: '尾帧', reference: '主体参考' };
const PROMPT_REFERENCE_LABELS: Record<VideoRole, string> = { first: '【首帧图】', last: '【尾帧图】', reference: '【主体参考图】' };
export const VIDEO_PROMPT_LIMIT = 6000;

export interface VideoModel {
  id: string;
  label: string;
  provider: string;
  sku: string;
  max_seconds: number;
  resolutions: string[];
  enabled?: boolean;
  ratios?: string[];
  default_resolution: string;
  inputs: VideoInput[];
  live_inputs?: VideoInput[];
  draft: boolean;
  live_available: boolean;
}

export interface VideoConfig {
  enabled: true;
  available: true;
  ready: boolean;
  mode: VideoMode;
  live_allowed: boolean;
  live_tools: boolean;
  max_shots: number;
  ratios: string[];
  models: VideoModel[];
  sample: string;
}

export type VideoAccessStatus = VideoConfig | { enabled: false; available: boolean; ready: false };
export const VIDEO_ACCESS_REQUIRED_EVENT = 'nandou-video-access-required';
export const isStudioVideo = (url: string) => url.startsWith('/studio-agent/workbench/video/media/');

export interface VideoJob {
  id: string;
  project: string;
  shot?: string;
  status: 'queued' | 'submitting' | 'processing' | 'delivery_pending' | 'outcome_unknown' | 'completed' | 'failed';
  mode: VideoMode;
  action: 'generate' | 'export';
  duration: number;
  ratio: string;
  model?: string;
  resolution?: string;
  draft?: boolean;
  draft_source?: string;
  created_at: number;
  url?: string;
  download_url?: string;
  poster?: string;
  tail?: string;
  width?: number;
  height?: number;
  audio?: boolean;
  provider_task?: string;
  quote?: VideoQuote;
  usage_cost?: number;
  prompt_excerpt?: string;
  error?: string;
}

export interface VideoHistoryPage { items: VideoJob[]; next: string | null }

export type VideoMode = 'local' | 'live';
export interface VideoQuote { provider: string; currency: 'CNY' | 'USD'; amount: number }
export const videoMoney = (amount: number, currency: VideoQuote['currency']) =>
  (currency === 'CNY' ? '¥' : '$') + amount.toFixed(2);

export interface VideoTrim { id: string; start: number; end: number }
export interface VideoShot {
  id: string;
  name: string;
  prompt: string;
  model: string;
  input: VideoInput;
  ratio: string;
  resolution: string;
  duration: number;
  audio: boolean;
  draft: boolean;
  refs: Partial<Record<VideoRole, string>>;
  version?: string;
  sourceVersion?: string;
  trim?: VideoTrim;
}

export interface VideoProject {
  id: string;
  name: string;
  ratio: string;
  selected: string;
  assets: VideoAsset[];
  shots: VideoShot[];
}
export type VideoAsset = WorkImage & { id: string };

export function restoreVideoDraft(_key: string, saved: VideoDraft): VideoDraft {
  const restore = (item: VideoProject) => ({ ...item, assets: item.assets.map(asset => asset.id ? asset : { ...asset, id: createId() }) });
  return { ...saved, quick: restore(saved.quick), projects: saved.projects.map(restore) };
}

export function videoPrompt(project: VideoProject, shot: VideoShot) {
  const byToken = new Map(project.assets.map(asset => [referenceToken(asset.id), asset.url]));
  let unbound = false;
  const text = mentionParts(shot.prompt).map(part => {
    if (!part.startsWith('⟦ref:') || !part.endsWith('⟧')) return part;
    const url = byToken.get(part);
    const role = url && VIDEO_ROLES[shot.input].find(role => shot.refs[role] === url);
    if (role) return PROMPT_REFERENCE_LABELS[role];
    unbound = true;
    return part;
  }).join('');
  return { text, unbound };
}

export function bindVideoPrompt(project: VideoProject, shot: VideoShot, text: string) {
  return VIDEO_ROLES[shot.input].reduce((value, role) => {
    const asset = project.assets.find(item => item.url === shot.refs[role]);
    return asset ? value.replaceAll(PROMPT_REFERENCE_LABELS[role], referenceToken(asset.id)) : value;
  }, text);
}

type VideoRequest = { id: string; project: string };
type RenderRequest = VideoRequest & Pick<VideoShot, 'prompt' | 'model' | 'input' | 'duration' | 'ratio' | 'resolution' | 'audio' | 'draft' | 'refs'> & {
  shot: string; draft_source?: string; mode: VideoMode; approved_quote?: VideoQuote; confirm_paid?: boolean;
};
type ExportRequest = VideoRequest & { ratio: string; clips: VideoTrim[] };
export type VideoTicket = { action: 'generate'; body: RenderRequest } | { action: 'export'; body: ExportRequest };
export interface VideoDraft { mode: 'quick' | 'board'; quick: VideoProject; selected: string; projects: VideoProject[]; tickets: VideoTicket[] }

export function makeShot(name: string, ratio: string, overrides: Partial<VideoShot> = {}): VideoShot {
  return {
    id: createId(), name, prompt: '', model: 'seedance-flash', input: 'first', ratio, resolution: '720p',
    duration: 5, audio: false, draft: false, refs: {}, ...overrides,
  };
}

export function makeProject(name: string, models: VideoModel[] = []): VideoProject {
  const blank = makeShot('镜头 1', '16:9');
  const model = models.find(item => item.id === blank.model && item.enabled !== false) ?? models.find(item => item.enabled !== false);
  const shot = model ? updateModel(blank, model) : blank;
  return { id: createId(), name, ratio: '16:9', assets: [], shots: [shot], selected: shot.id };
}

export function makeDraft(models: VideoModel[] = []): VideoDraft {
  const project = makeProject('未命名短片', models);
  return { mode: 'quick', quick: makeProject('快速生视频', models), selected: project.id, projects: [project], tickets: [] };
}

export function isVideoActive(job: VideoJob) {
  return ['queued', 'submitting', 'processing', 'delivery_pending'].includes(job.status);
}

export function updateModel(shot: VideoShot, model: VideoModel): VideoShot {
  return { ...shot, model: model.id, input: model.inputs.includes(shot.input) ? shot.input : model.inputs[0],
    duration: Math.min(shot.duration, model.max_seconds), draft: false, resolution: model.default_resolution,
    ratio: model.ratios?.length && !model.ratios.includes(shot.ratio) ? model.ratios[0] : shot.ratio };
}

export function renderTicket(project: VideoProject, shot: VideoShot, mode: VideoMode): Extract<VideoTicket, { action: 'generate' }> {
  const { model, input, ratio, resolution, duration, audio, draft } = shot;
  const { text: prompt } = videoPrompt(project, shot);
  const refs = Object.fromEntries(VIDEO_ROLES[input].map(role => [role, shot.refs[role]]));
  return { action: 'generate', body: { id: createId(), project: project.id, shot: shot.id, mode, model, input, prompt,
    ratio, resolution, duration, audio, draft, refs } };
}

export async function videoRequest<T>(path: string, data?: object, signal?: AbortSignal) {
  try { return await workRequest<T>('video/' + path, data, signal); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'video_access_required')
      window.dispatchEvent(new Event(VIDEO_ACCESS_REQUIRED_EVENT));
    throw error;
  }
}

export function parseScript(value: string, capacity: number) {
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > capacity || lines.some(line => line.length > 420))
    throw new Error('请输入 1 至 ' + capacity + ' 个镜头，每行最多 420 字。');
  return lines.map((line, index) => {
    const split = line.search(/[|｜]/);
    const name = split < 0 ? '' : line.slice(0, split).trim().slice(0, 48);
    const prompt = split < 0 ? line : line.slice(split + 1).trim();
    if (!prompt) throw new Error('请补全竖线后的镜头描述。');
    return { name: name || '镜头 ' + (index + 1), prompt };
  });
}

export function promptPreview(shot: VideoShot) {
  const text = shot.prompt.trim();
  if (!text) return '';
  if (shot.model === 'h3') {
    if (text.includes('overall_soundscape:')) return text;
    const sound = '\n\noverall_soundscape: ' + (shot.audio ? 'Use the requested diegetic ambience.' : 'None.') + '\n\nnon_diegetic_music: None.';
    if (shot.input === 'reference') {
      return 'subject_definitions:\n<Subject 1> is the product shown in <Picture 1>.\n\nsummary: ' + shot.duration +
        '-second product shot.\n\nretention_analysis: Preserve the referenced product geometry and colors.\n\ndetailed_description: [Shot 1] ' + text + sound;
    }
    const start = shot.input === 'first' ? 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n' :
      shot.input === 'frames' ? 'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the ' + shot.duration.toFixed(2) + '-second mark of the target video.\n\n' : '';
    return start + 'integrated_multimodal_description: [Shot 1] ' + text + sound;
  }
  if (/^\[0–\d+ 秒\]/.test(text)) return text;
  const head = shot.input === 'text' ? '' : shot.input === 'reference' ? '按参考图保留商品外观与颜色。' : '从所选首帧出发，保留商品外观与颜色。';
  const tail = shot.input === 'frames' ? ' 收束到所选尾帧。' : '';
  return '[0–' + shot.duration + ' 秒] ' + head + text + tail;
}

export function downloadStoryboard(project: VideoProject, versions: (shot: VideoShot) => VideoJob | undefined) {
  const csvCell = (value: string) =>
    '"' + (/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : value).replaceAll('"', '""') + '"';
  const rows = [['镜头', '名称', '描述', '模型', '生成时长（秒）', '使用时长（秒）', '画幅', '选用任务']];
  project.shots.forEach((shot, index) => {
    const version = versions(shot);
    const trim = version && shot.trim?.id === version.id ? shot.trim : undefined;
    rows.push([String(index + 1), shot.name, videoPrompt(project, shot).text, shot.model, String(shot.duration),
      trim ? (trim.end - trim.start).toFixed(2) : String(version?.duration ?? shot.duration), shot.ratio, version?.id ?? '']);
  });
  const url = URL.createObjectURL(new Blob(['\uFEFF', rows.map(row => row.map(csvCell).join(',')).join('\r\n')], {type: 'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = (project.name || '分镜') + '-分镜表.csv';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

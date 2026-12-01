import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useModalDialog } from '../useModalDialog';
import { parseScript, promptPreview, type VideoShot } from '../video-studio';
import { videoPromptTemplates, videoSequenceTemplates } from '../video-templates';
import type { WorkImage } from '../workbench-api';
import GlassTabs from './GlassTabs';
import ModalPortal from './ModalPortal';
import Icon from './Icon';

export function VideoDialog({ title, close, children, className = '' }: { title: string; close: () => void; children: ReactNode; className?: string }) {
  const label = useId();
  const dialog = useRef<HTMLElement>(null);
  useModalDialog(true, dialog, close);
  return <ModalPortal><div className="modal-backdrop" onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section ref={dialog} className={`modal video-dialog ${className}`} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={label}>
      <header><h2 id={label}>{title}</h2><button className="icon-button" aria-label="关闭" onClick={close}><Icon name="close" size={18}/></button></header>
      {children}
    </section>
  </div></ModalPortal>;
}

export function videoThumbnail(url: string) {
  return /^(?:\/View\/|\/Output\/|\/studio-results\/|\/studio-agent\/workbench\/media\/)/.test(url) ? url + '?preview=1' : url;
}

export function VideoAssetsDialog({ title, images, close, onChoose, onUpload }: {
  title: string; images: WorkImage[]; close: () => void; onChoose: (asset: WorkImage) => void;
  onUpload: (file: File) => Promise<WorkImage>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [limit, setLimit] = useState(15);
  const grid = useRef<HTMLDivElement>(null);
  const firstAdded = useRef<number | null>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => {
    const index = firstAdded.current;
    firstAdded.current = null;
    if (index === null) return;
    const card = grid.current?.children.item(index);
    if (card instanceof HTMLButtonElement) card.focus();
  }, [limit]);
  return <VideoDialog title={title} close={close} className="video-assets-dialog">
    <div className="video-dialog-tools"><button className="quiet-button" data-autofocus disabled={uploading} onClick={() => fileInput.current?.click()}><Icon name="plus" size={15}/>{uploading ? '正在上传…' : '上传图片'}</button>
      <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,.mpo" hidden onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        setUploading(true);
        setNotice('');
        void onUpload(file).then(asset => { if (mounted.current) onChoose(asset); })
          .catch(error => { if (mounted.current) setNotice(String(error.message ?? error)); })
          .finally(() => { if (mounted.current) setUploading(false); });
      }}/></div>
    {notice && <p role="alert" className="video-error">{notice}</p>}
    <div className="video-assets-grid" ref={grid}>{images.slice(0, limit).map(image => <button key={image.url} type="button" className="video-asset-card" onClick={() => onChoose(image)}>
      <img src={videoThumbnail(image.url)} alt="" loading="lazy" decoding="async" width={180} height={101}/><span title={image.name}>{image.name}</span>
    </button>)}</div>
    {images.length > limit && <button type="button" className="quiet-button" onClick={() => {
      firstAdded.current = limit;
      setLimit(limit + 15);
    }}>查看更多图片</button>}
  </VideoDialog>;
}

export function VideoPromptDialog({ shot, close, apply }: { shot: VideoShot; close: () => void; apply: (prompt: string) => void }) {
  const [value, setValue] = useState(() => promptPreview(shot));
  return <VideoDialog title="提示词预览" close={close}>
    <div className="video-prompt-preview"><label>原始描述<textarea readOnly value={shot.prompt} rows={9}/></label>
      <label>{shot.model === 'h3' ? 'H3 格式草稿' : '镜头提示词'}<textarea data-autofocus value={value} onChange={event => setValue(event.target.value)} rows={9} maxLength={6000}/></label></div>
    {shot.model === 'h3' && <p className="panel-note">用英文填写镜头描述，保留对白和画面文字的原语言。</p>}
    <footer><button className="quiet-button" onClick={close}>取消</button><button className="primary-button" disabled={!value.trim()} onClick={() => apply(value.trim())}>应用到镜头</button></footer>
  </VideoDialog>;
}

export function VideoScriptDialog({ capacity, close, apply }: {
  capacity: number; close: () => void; apply: (shots: Pick<VideoShot, 'name' | 'prompt'>[]) => void;
}) {
  const [text, setText] = useState('');
  const [shots, setShots] = useState<Pick<VideoShot, 'name' | 'prompt'>[]>([]);
  const [error, setError] = useState('');
  return <VideoDialog title="拆分脚本" close={close}>
    <p className="panel-note">每行一个镜头。用竖线分隔名称和描述。确认后添加到分镜末尾。</p>
    <label>脚本<textarea data-autofocus rows={5} maxLength={5500} value={text} placeholder="开场 | 镜头缓慢推近，展示完整商品" onChange={event => { setText(event.target.value); setShots([]); setError(''); }}/></label>
    {shots.length > 0 && <ol className="video-script-list">{shots.map((shot, index) => <li key={index}><strong>{shot.name}</strong><span>{shot.prompt}</span></li>)}</ol>}
    {error && <p role="alert" className="video-error">{error}</p>}
    <footer><button className="quiet-button" onClick={() => {
      try { setShots(parseScript(text, capacity)); setError(''); }
      catch (error) { setError((error as Error).message); }
    }}>预览拆分</button><button className="primary-button" disabled={!shots.length} onClick={() => apply(shots)}>添加到分镜</button></footer>
  </VideoDialog>;
}

export function VideoTemplateDialog({ sequence, capacity, close, apply }: {
  sequence: boolean; capacity: number; close: () => void;
  apply: (shots: Pick<VideoShot, 'name' | 'prompt'>[]) => void;
}) {
  const [selected, setSelected] = useState(0);
  const templates = sequence ? videoSequenceTemplates : videoPromptTemplates.map(shot => ({ name: shot.name, shots: [shot] }));
  const template = templates[selected];
  const fits = !sequence || template.shots.length <= capacity;
  return <VideoDialog title={sequence ? '分镜模板' : '提示词模板'} close={close}>
    <GlassTabs className="segmented video-template-tabs" role="group" aria-label="选择模板">
      {templates.map(({name}, index) => <button key={name} aria-pressed={index === selected} data-autofocus={index === 0 || undefined}
        className={index === selected ? 'selected' : ''} onClick={() => setSelected(index)}>{name}</button>)}
    </GlassTabs>
    <ol className="video-template-shots">{template.shots.map(shot => <li key={shot.name}>
      {sequence && <strong>{shot.name}</strong>}<p>{shot.prompt}</p>
    </li>)}</ol>
    {!fits && <p className="panel-note">当前项目剩余 {capacity} 个镜头位置。</p>}
    <footer><button className="quiet-button" onClick={close}>取消</button>
      <button className="primary-button" disabled={!fits} onClick={() => apply(template.shots)}>{sequence ? '添加到分镜' : '插入到描述'}</button></footer>
  </VideoDialog>;
}

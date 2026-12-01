import PromptEditor, { type PromptEditorHandle } from './PromptEditor';
import { instructionsOnly } from '../reference-mentions';
import { historyImageDragCount, takeHistoryImageDrag } from '../history-image-drag';
import GlassTabs from './GlassTabs';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useDismissibleLayer } from '../useDismissibleLayer';
import { availableModes } from '../generation-contract';
import { referenceLimit } from '../cloud-contract';
import type { CloudModelCapability, CloudQuote, DeploymentConfig, GenerationSettings, LocalModelPolicy, Model, ParamSchema, RatioId, ReferenceImage, ResolutionId } from '../types';
import Icon from './Icon';
import ParameterPanel from './ParameterPanel';
import GenerationPresets from './GenerationPresets';
import type { useStudio } from '../useStudio';
import GenerationQuote from './GenerationQuote';
import ReferenceDock from './ReferenceDock';
import type { WorkImage } from '../workbench-api';
import type { ReactNode, Ref } from 'react';

const modelDescriptions: Record<string, string> = {
  original: '本地生成与参考图编辑，适合细节对照和精修',
  official_turbo: '本地快速生成与参考图编辑，适合试构图、改提示词',
  'gemini-nano-banana-2.1': '多样风格与高分辨率输出，适合商品场景创意',
  'gpt-image-2.6-flare': '图像生成与编辑，适合商品场景和广告创意',
  'gpt-image-2.6-sunburst': '参考图编辑优先，适合保留商品后调整场景',
};

export default function Composer({ openBoard, editorRef, settings, config, params, models, prompt, references, editing, setPrompt, update,
  setGeometry, addReferences, reorderReferences, removeReference, selectModel, selectLocal, selectCloud, cloudModel, localPolicy, cloudModels, cloudConfigured, cloudCapabilityError, creditQuote, presetControls, polisher, generate, busy, importingHistoryImages, ready }: {
  settings: GenerationSettings; config: DeploymentConfig; params: ParamSchema[]; models: Model[];
  openBoard: (image: WorkImage) => void;
  editorRef: Ref<PromptEditorHandle>; prompt: string; references: ReferenceImage[]; editing: boolean;
  setPrompt: (value: string) => void;
  update: (changes: Partial<GenerationSettings>) => void;
  setGeometry: (ratio: RatioId, resolution: ResolutionId) => void;
  addReferences: (files: FileList | File[]) => Promise<void>; removeReference: (id: string) => void; reorderReferences: (images: ReferenceImage[]) => void;
  selectModel: (model: string) => void; generate: () => void; busy: boolean; importingHistoryImages: boolean; ready: boolean;
  selectLocal: () => void; selectCloud: (id: string) => void; cloudModel?: CloudModelCapability; cloudModels: CloudModelCapability[]; cloudConfigured: boolean; cloudCapabilityError: string;
  localPolicy?: LocalModelPolicy;
  creditQuote: { quote: CloudQuote | null; loading: boolean; error: string };
  polisher: ReactNode;
  presetControls: ReturnType<typeof useStudio>['presetControls'];
}) {
  const [panel, setPanel] = useState<'size' | 'mode' | 'model' | null>(null);
  const reduced = useReducedMotion();
  const panelMotion = {initial: {opacity: 0, y: 12, scale: .94}, animate: {opacity: 1, y: 0, scale: 1}, exit: {opacity: 0, y: 8, scale: .97}, transition: {duration: reduced ? 0 : .32, ease: [.22,1,.36,1] as [number,number,number,number]}};
  const [dragging, setDragging] = useState(false);
  const [historyDragCount, setHistoryDragCount] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const quoteDescriptionId = useId();
  const closePanel = useCallback(() => setPanel(null), []);
  const modes = availableModes(models, config);
  const mode = modes.find(item => item.model === settings.model);
  const ratioLabel = ['smart', 'auto'].includes(settings.ratio) ? '智能' : settings.ratio === 'custom' ? '自定义' : settings.ratio;
  const referenceSize = editing && cloudModel?.editUsesReferenceSize;
  const sizeLabel = referenceSize ? '参考图尺寸由模型决定' : settings.ratio === 'custom' && cloudModel?.exactSizeWithoutResolution
    ? `${settings.width || '—'}×${settings.height || '—'}` : `${ratioLabel} · ${settings.resolution}`;
  const maxReferences = cloudModel ? referenceLimit(cloudModel) : Math.min(localPolicy?.maxReferences ?? Infinity, config.maxReferences ?? 3);
  const steps = params.find(param => param.id === 'steps');
  const cfg = params.find(param => param.id === 'cfgscale');

  useDismissibleLayer(Boolean(panel), composer, closePanel);
  useEffect(() => {
    const reset = () => { setDragging(false); setHistoryDragCount(0); };
    document.addEventListener('dragend', reset);
    return () => document.removeEventListener('dragend', reset);
  }, []);

  const chooseFiles = addReferences;
  const supported = !cloudModel || cloudModel.operations.includes(editing ? 'edit' : 'generate');
  const canSubmit = ready && !busy && !importingHistoryImages && Boolean(instructionsOnly(prompt)) && supported;
  const submit = () => { if (canSubmit) {setPanel(null); generate();} };

  return <>
    <div className={`composer ${dragging ? 'is-dragging' : ''}`} ref={composer}
      onDragOver={event => {
        const count = historyImageDragCount(event.dataTransfer);
        if (count || event.dataTransfer.types.includes('Files')) {
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true); setHistoryDragCount(count);
        }
      }}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) { setDragging(false); setHistoryDragCount(0); } }}
      onDrop={event => {
        event.preventDefault(); setDragging(false); setHistoryDragCount(0);
        const history = takeHistoryImageDrag(event.dataTransfer);
        if (history) { void history.add(); return; }
        if (event.dataTransfer.files.length) void chooseFiles(event.dataTransfer.files);
      }}>
      {(historyDragCount > 0 || importingHistoryImages) && <div className="history-composer-drop" role="status">
        {importingHistoryImages ? '正在读取参考图…' : `松开添加 ${historyDragCount} 张参考图`}
      </div>}
      <div className="prompt-row">
        <ReferenceDock openBoard={openBoard} references={references} add={() => fileInput.current?.click()} paste={chooseFiles} reorder={reorderReferences} remove={removeReference} maxReferences={maxReferences} />
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={event => { if (event.target.files) void chooseFiles(event.target.files); event.target.value = ''; }} />
        <div className="prompt-content">
          <PromptEditor editorRef={editorRef} label="图像提示词" value={prompt} references={references} change={setPrompt} submit={submit}
            placeholder={editing ? '上传参考图，描述你希望进行的修改…' : '描述你想生成的画面，或上传参考图进行编辑…'} />
        </div>
      </div>
      <div className="composer-toolbar">
        <div className="toolbar-controls" inert={!presetControls.initialized}>
          <div className="control-anchor">
            <button className={`toolbar-button ${panel === 'model' ? 'active' : ''}`} aria-expanded={panel === 'model'} data-layer-trigger onClick={() => setPanel(panel === 'model' ? null : 'model')} title={modelDescriptions[cloudModel?.id ?? mode?.id ?? ''] ?? '选择图像模型'}>
              <Icon name="cube" size={18} /><span className="model-name">{cloudModel?.label ?? `Qwen-Image-2.1 · ${mode?.label ?? '本地'}`}</span><Icon name="chevron" size={13} />
            </button>
            <AnimatePresence>{panel === 'model' ? <motion.div key="model" {...panelMotion} data-motion-layer className="model-panel popover" role="dialog" aria-label="选择模型">
              <div className="model-menu-heading"><p className="popover-heading">选择模型</p><a href="/studio/model-guide.html">模型怎么选</a></div>
              {!modes.length ? <button className={`model-option ${!cloudModel ? 'selected' : ''}`} onClick={() => { selectLocal(); setPanel(null); }}><span><strong>Qwen-Image-2.1 · 本地</strong><small>模型准备中</small></span>{!cloudModel ? <Icon name="check" size={17} /> : null}</button> : null}
              {modes.length ? modes.map(item => <button key={item.id} className={`model-option ${!cloudModel && item.model === settings.model ? 'selected' : ''}`} onClick={() => { selectModel(item.model); setPanel(null); }}>
                <span><strong>Qwen-Image-2.1 · {item.label}</strong><small>{modelDescriptions[item.id] ?? modelDescriptions.original}</small></span>{!cloudModel && item.model === settings.model ? <Icon name="check" size={17} /> : null}
              </button>) : <p className="panel-note">服务尚未发现 Qwen-Image-2.1 模型。</p>}
              {cloudModels.map(item => <button key={item.id} className={`model-option ${item.id === cloudModel?.id ? 'selected' : ''}`} onClick={() => { selectCloud(item.id); setPanel(null); }}><span><strong>{item.label}</strong><small>{modelDescriptions[item.id] ?? '图像生成与参考图编辑'}{cloudConfigured ? '' : ' · 待配置'}</small></span>{item.id === cloudModel?.id ? <Icon name="check" size={17} /> : null}</button>)}
              {cloudCapabilityError ? <p className="panel-note">云模型能力读取失败，请刷新连接。</p> : null}
            </motion.div> : null}</AnimatePresence>
          </div>
          <div className="control-anchor">
            <button className={`toolbar-button ${panel === 'mode' ? 'active' : ''}`} aria-expanded={panel === 'mode'} data-layer-trigger onClick={() => setPanel(panel === 'mode' ? null : 'mode')}>
              <Icon name="settings" size={18} /><span>{cloudModel ? '图像质量' : mode?.label ?? '标准'}</span><Icon name="chevron" size={13} />
            </button>
            <AnimatePresence>{panel === 'mode' ? <motion.div key="mode" {...panelMotion} data-motion-layer className="mode-panel popover" role="dialog" aria-label="生成模式">
              {cloudModel ? <><p className="popover-heading">图像质量</p>{cloudModel.qualities.length ? <GlassTabs className="segmented mode-options">{cloudModel.qualities.map(quality => <button key={quality} className={settings.quality === quality ? 'selected' : ''} onClick={() => update({ quality })}>{({ auto: '自动', low: '低', medium: '中', high: '高' } as Record<string, string>)[quality] ?? quality}</button>)}</GlassTabs> : <p className="panel-note">当前模型未提供可选质量参数。</p>}{cloudModel.id.startsWith('gpt-image-2.6-') ? <p className="panel-note">默认中档（medium）；高与 xhigh 需手动选择，分辨率变化不会提高档位。</p> : null}<p className="panel-note">参考图：{cloudModel.maxReferences == null ? `服务未声明固定上限，界面上限 ${maxReferences} 张` : `最多 ${maxReferences} 张`}。</p></> : <>
              <p className="popover-heading">生成模式</p>
              <GlassTabs className="segmented mode-options">{modes.map(item => <button key={item.id} className={item.model === settings.model ? 'selected' : ''} onClick={() => selectModel(item.model)}>{item.label}</button>)}</GlassTabs>
              {mode?.detail ? <p className="panel-note">{mode.detail}</p> : null}
              <div className="advanced-fields">
                <label>采样步数<input type="number" min={steps?.min ?? 1} max={Math.min(localPolicy?.maxSteps ?? Infinity, steps?.max ?? 200)} value={settings.steps} onChange={event => update({ steps: Number(event.target.value) })} /></label>
                <label>提示词引导<input type="number" min={cfg?.min ?? 0} max={cfg?.max ?? 100} step="0.1" value={settings.cfg} onChange={event => update({ cfg: Number(event.target.value) })} /></label>
                <label className="seed-field">种子<span><input inputMode="numeric" value={settings.seed} onChange={event => update({ seed: event.target.value })} /><button className="icon-button" title="随机种子" aria-label="设为随机种子" onClick={() => update({ seed: '-1' })}><Icon name="refresh" size={16} /></button></span></label>
              </div>
              <p className="panel-note">种子 -1 为随机；固定种子便于比较。</p>
              </>}
            </motion.div> : null}</AnimatePresence>
          </div>
          <div className="control-anchor size-anchor">
            <button className={`toolbar-button size-button ${panel === 'size' ? 'active' : ''}`} aria-expanded={panel === 'size'} data-layer-trigger onClick={() => setPanel(panel === 'size' ? null : 'size')}>
              <Icon name="expand" size={17} /><span>{settings.outputFormat === 'gif' ? `GIF · ${settings.gifWidth ?? 512}×${settings.gifHeight ?? 512}` : `${settings.outputFormat === 'svg' ? 'SVG · ' : ''}${sizeLabel}`}<span className="control-dot">·</span>{settings.count} 张</span><Icon name="chevron" size={13} />
            </button>
            <AnimatePresence>{panel === 'size' ? <ParameterPanel key="size" settings={settings} config={config} cloudModel={cloudModel} localPolicy={localPolicy} referenceSize={referenceSize} update={update} setGeometry={setGeometry} close={closePanel} /> : null}</AnimatePresence>
          </div>
          <GenerationPresets controls={presetControls} settings={settings} modelLabel={cloudModel?.label ?? `Qwen · ${mode?.label ?? '本地'}`}/>
        </div>
        <div className="generation-actions"><GenerationQuote local={!cloudModel} quote={creditQuote.quote} loading={creditQuote.loading} error={creditQuote.error} descriptionId={quoteDescriptionId} />
        {polisher}
        <button className="generate-button" onClick={submit} disabled={!canSubmit} title={busy ? '正在生成' : '生成图像 · Ctrl / ⌘ + Enter'} aria-label={busy ? '生成中' : '生成图像'} aria-describedby={quoteDescriptionId}>
          <Icon name={busy ? 'spark' : 'arrow'} size={22} className={busy ? 'spinning' : 'send-arrow'} />
        </button>
        </div>
      </div>
    </div>
    {!supported && <p className="panel-note" role="status">{editing?'当前模型仅支持文字生成，请移除参考图或更换模型。':'请添加参考图，或选择支持文字生成的模型。'}</p>}
  </>;
}

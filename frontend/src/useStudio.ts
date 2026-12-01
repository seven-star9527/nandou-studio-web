import { appendMentions, bindMentions, removeMentions, resolveMentions } from './reference-mentions';
import { createId } from './id';
import { requestPresets, type GenerationPreset, type PresetChange } from './generation-presets';
import { readReferenceImage, restoreTaskReferences } from './task-references';
import { checkImageBatch } from './image-upload-limits';
import { useDraft } from './useDraft';
import { accountStorageKey } from './account-storage';
import { useCallback, useEffect, useRef, useState } from 'react';
import { loadDeployment, parseArtwork, SwarmClient } from './api';
import { availableModes, buildGenerationRequest, configurationIssue, modelDefaults } from './generation-contract';
import { dimensions } from './resolution-policy';
import { currentCloudModel, buildCloudRequest, cloudArtworkSettings, cloudDimensions, cloudParameters, mergeArtwork, referenceLimit, taskArtworks } from './cloud-contract';
import { useCloudStudio } from './useCloudStudio';
import { useCloudQuote } from './useCloudQuote';
import { localProgress, mergeJobProgress } from './job-progress';
import { isActiveJob, reconcileHistory } from './history-view-contract';
import { queueJobPatch, restoreQueuedJob, restoredTaskPatch } from './queue-contract';
import { needsAutoPolish, validPolishResult, type PolishResult } from './commerce-contract';
import type { Artwork, BackendStatus, DeploymentConfig, GenerationSettings, Job, Model, ParamSchema, RatioId, ReferenceImage, ResolutionId } from './types';

const INITIAL: GenerationSettings = { ratio: '1:1', resolution: '1K', width: 1024, height: 1024, count: 1, model: '', steps: 20, cfg: 7, seed: '-1', quality: 'medium' };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useStudio(account: string) {
  const client = useRef(new SwarmClient()).current;
  const socket = useRef<WebSocket | null>(null);
  const activeJob = useRef<Job | null>(null);
  const paramsRef = useRef<ParamSchema[]>([]);
  const configRef = useRef<DeploymentConfig>({});
  const mounted = useRef(true);
  const hiddenTasks = useRef(new Set<string>());
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(true);
  const [error, setError] = useState('');
  const [polishing, setPolishing] = useState(false);
  const submitLock = useRef(false);
  const polishAbort = useRef<AbortController | null>(null);
  const appliedPolish = useRef<{prompt:string; references:ReferenceImage[]} | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [status, setStatus] = useState<BackendStatus>({});
  const [params, setParams] = useState<ParamSchema[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [config, setConfig] = useState<DeploymentConfig>({});
  const [settings, setSettings] = useState<GenerationSettings>(INITIAL);
  const [draft, setDraft, draftReady, draftError] = useDraft(accountStorageKey('draft:studio'), { prompt: '', references: [] as ReferenceImage[], minReferences: 0 });
  const {prompt, references, minReferences} = draft;
  const generationContext = useRef({prompt, references, settings});
  generationContext.current = {prompt, references, settings};
  const setPrompt = useCallback((prompt: string) => setDraft(d => ({...d, prompt, minReferences:prompt.trim()?d.minReferences:0})), [setDraft]);
  const applyPolishedPrompt = (value: string) => {
    const bound = bindMentions(value, references);
    appliedPolish.current = {prompt:bound, references};
    setPrompt(bound);
  };
  const setReferences = useCallback((action: ReferenceImage[] | ((old: ReferenceImage[]) => ReferenceImage[])) => setDraft(d => {
    const references = typeof action === 'function' ? action(d.references) : action;
    const added = references.filter(ref => !d.references.some(old => old.id === ref.id));
    const removed = d.references.filter(ref => !references.some(next => next.id === ref.id));
    return {...d, references, prompt:appendMentions(removeMentions(d.prompt, removed.map(ref => ref.id)), added)};
  }), [setDraft]);
  const setTemplate = useCallback((prompt:string, minReferences=0) => setDraft(d=>({...d,prompt,minReferences})),[setDraft]);
  const [history, setHistory] = useState<Artwork[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [cloudModelId, setCloudModelId] = useState<string | null>('gpt-image-2.6-flare');
  const receiveArtwork = useCallback((artwork: Artwork) => {
    if (!artwork.taskId || !hiddenTasks.current.has(artwork.taskId)) setHistory(previous => mergeArtwork(previous, artwork));
  }, []);
  const cloud = useCloudStudio(client, receiveArtwork);
  const loadCloudCapabilities = cloud.loadCapabilities;
  const refreshCloudTasks = cloud.refreshTasks;
  const cloudModel = cloud.capabilities?.models.find(model => model.id === cloudModelId);
  const localPolicy = cloud.capabilities?.localPolicies?.[settings.model];
  useEffect(() => {
    if (!cloud.capabilities || cloudModelId === null || cloudModel) return;
    const next = cloud.capabilities.models[0];
    if (!next) { setCloudModelId(null); return; }
    const resolution = next.resolutions[0];
    const ratio = next.ratios.includes('1:1') ? '1:1' : next.ratios[0];
    setCloudModelId(next.id);
    setSettings(previous=>({...previous,ratio,resolution,...cloudDimensions(next,ratio,resolution),count:1,
      outputFormat:next.formats?.[0] ?? 'png',quality:next.qualities.includes('medium')?'medium':next.qualities[0] ?? ''}));
  }, [cloud.capabilities,cloudModelId,cloudModel]);
  const creditQuote = useCloudQuote(client, connected, cloudModel, settings, resolveMentions(prompt,references), references.length>0);
  const displayJob = cloud.job && (!job || cloud.job.started > job.started) ? cloud.job : job;
  const backendReady = ['running', 'some_loading'].includes(status.backend_status?.status ?? '');
  const localReady = cloud.capabilities?.localReadiness?.[settings.model] === true;
  const configurationError = configurationIssue(settings.model, params, config);

  const [presets, setPresets] = useState<GenerationPreset[]>([]);
  const [presetsRead, setPresetsRead] = useState(false);
  const [presetsInitialized, setPresetsInitialized] = useState(false);
  const [presetError, setPresetError] = useState('');
  const [presetBusy, setPresetBusy] = useState(false);
  const changingPreset = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const lastDefault = useRef<string | undefined>(undefined);
  const readPresets = useCallback(async () => {
    try {
      const entries = await requestPresets(account);
      if (mounted.current) { setPresets(entries); setPresetError(''); }
      if (mounted.current) setPresetsRead(true);
    } catch { if (mounted.current) setPresetError('未能读取账号的生图配置。'); }
  }, [account]);
  useEffect(() => {
    void readPresets();
    if (!('BroadcastChannel' in window)) return;
    const updates = new BroadcastChannel('studio-generation-presets:' + account);
    channel.current = updates;
    updates.onmessage = () => { void readPresets(); };
    return () => { updates.close(); channel.current = null; };
  }, [account, readPresets]);

  const validatePreset = (preset: Pick<GenerationPreset, 'cloudModel' | 'settings'>) => {
    const s = preset.settings;
    if (preset.cloudModel !== null) {
      const model = cloud.capabilities?.models.find(item => item.id === preset.cloudModel);
      if (!model) throw new Error('配置中的云模型暂不可用。');
      cloudParameters(model, s);
    } else {
      if (!availableModes(models, config).some(item => item.model === s.model) || config.resolutions?.[s.resolution]?.status === 'disabled') throw new Error('配置中的本地模型或分辨率暂不可用。');
      buildGenerationRequest(s, '配置校验', [], params, config);
    }
  };
  const applyPreset = (entry: GenerationPreset) => {
    validatePreset(entry);
    setCloudModelId(entry.cloudModel);
    setSettings(previous => ({...entry.settings, ...(entry.cloudModel ? {model: previous.model} : {}),
      ...(!entry.cloudModel && entry.settings.ratio === 'smart' ? dimensions('smart', entry.settings.resolution, references[0]) : {})}));
  };
  const maxReferences = cloudModel ? referenceLimit(cloudModel) : Math.min(localPolicy?.maxReferences ?? Infinity, config.maxReferences ?? 3);
  const current = useRef({applyPreset, presets, settings, cloudModelId, maxReferences, cloudModel});
  current.current = {applyPreset, presets, settings, cloudModelId, maxReferences, cloudModel};
  useEffect(() => {
    if (!connected || !draftReady || !presetsRead || (presetsInitialized && lastDefault.current === presets[0]?.id)) return;
    lastDefault.current = presets[0]?.id;
    try { if (presets[0]) current.current.applyPreset(presets[0]); }
    catch (e) { setError(`默认配置未应用：${errorText(e)}`); }
    setPresetsInitialized(true);
  }, [connected, draftReady, presetsRead, presetsInitialized, presets]);

  const changePreset = async (change: PresetChange) => {
    if (changingPreset.current) return;
    if (change.action === 'save') validatePreset(change);
    if (change.action === 'default') {
      const entry = presets.find(item => item.id === change.id);
      if (entry) validatePreset(entry);
    }
    changingPreset.current = true; setPresetBusy(true);
    try {
      const entries = await requestPresets(account, change);
      if (!mounted.current) return;
      setPresets(entries); setPresetError('');
      channel.current?.postMessage('changed');
    } finally { changingPreset.current = false; if (mounted.current) setPresetBusy(false); }
  };

  const historyRevision = useRef(0);
  const setCloudTasks = cloud.setTasks;
  useEffect(() => {
    const controller = new AbortController();
    const revision = historyRevision.current;
    setLoadingHistory(true);
    void client.savedHistory(controller.signal).then(({local, tasks}) => {
      if (controller.signal.aborted || revision !== historyRevision.current) return;
      setCloudTasks(tasks);
      setHistory(previous => reconcileHistory(previous, local, tasks.flatMap(task => taskArtworks(task)), activeJob.current?.id, hiddenTasks.current));
    }).catch(e => {
      if (!controller.signal.aborted && revision === historyRevision.current) setHistoryError(errorText(e));
    }).finally(() => {
      if (!controller.signal.aborted && revision === historyRevision.current) setLoadingHistory(false);
    });
    return () => controller.abort();
  }, [client, setCloudTasks]);

  const refreshHistory = useCallback(async () => {
    const revision = ++historyRevision.current;
    setLoadingHistory(true); setHistoryError('');
    try {
      const result = await Promise.allSettled([client.history(), refreshCloudTasks()]);
      if (!mounted.current || revision !== historyRevision.current) return;
      const images = result[0].status === 'fulfilled' ? result[0].value : undefined;
      const cloudImages = result[1].status === 'fulfilled' ? result[1].value.flatMap(task => taskArtworks(task)) : undefined;
      setHistory(previous => reconcileHistory(previous, images, cloudImages, isActiveJob(activeJob.current) ? activeJob.current?.id : undefined, hiddenTasks.current));
      if (result[0].status === 'rejected') setHistoryError(errorText(result[0].reason));
      if (result[1].status === 'rejected') { const cause = result[1].reason; setHistoryError(previous => `${previous ? `${previous}；` : ''}云记录：${errorText(cause)}`); }
      return images;
    } catch (e) { if (mounted.current) setHistoryError(errorText(e)); }
    finally { if (mounted.current && revision === historyRevision.current) setLoadingHistory(false); }
  }, [client, refreshCloudTasks]);

  const acceptBackendStatus = useCallback((value: BackendStatus) => {
    if (!mounted.current) return;
    setStatus(value);
    let current = activeJob.current;
    const restored = restoreQueuedJob(value.studio_task, value.studio_queue);
    if (restored && (!current || (!isActiveJob(current) && current.id !== restored.id && restored.started >= current.started))) current = restored;
    if (!current) return;
    const queuePatch = value.studio_queue ? queueJobPatch(current, value.studio_queue) : {};
    const terminalPatch = value.studio_task ? restoredTaskPatch(current, value.studio_task) : null;
    if (current !== activeJob.current || Object.keys(queuePatch).length || terminalPatch) {
      current = mergeJobProgress(current, { ...queuePatch, ...terminalPatch });
      activeJob.current = current; setJob(current);
    }
    if (current.restored && value.studio_task?.task_id === current.id && value.studio_task.status === 'completed' && current.phase !== 'complete') {
      const snapshot = value.studio_task;
      void refreshHistory().then(images => {
        const latest = activeJob.current;
        if (!mounted.current || !latest || latest.id !== snapshot.task_id || !images) return;
        const patch = restoredTaskPatch(latest, snapshot, images);
        if (patch) { activeJob.current = mergeJobProgress(latest, patch); setJob(activeJob.current); }
      });
    }
  }, [refreshHistory]);

  const connect = useCallback(async () => {
    setConnecting(true); setError('');
    try {
      const configPromise = loadDeployment().catch(() => ({} as DeploymentConfig));
      await client.connect();
      const [schema, deployment, currentStatus] = await Promise.all([client.schema(), configPromise, client.status(), loadCloudCapabilities()]);
      if (!mounted.current) return;
      paramsRef.current = schema.params; configRef.current = deployment;
      setParams(schema.params); setConfig(deployment); setModels(schema.models); acceptBackendStatus(currentStatus); setConnected(true);
      const modes = availableModes(schema.models, deployment);
      setSettings(previous => {
        const preferred = modes.find(mode => mode.model === previous.model) ?? modes.find(mode => mode.label === '标准') ?? modes[0];
        if (!preferred) return { ...previous, model: '' };
        if (previous.model === preferred.model) return previous;
        const defaults = modelDefaults(preferred.model, deployment);
        const defaultNumber = (id: string, fallback: number) => Number(defaults[id] ?? schema.params.find(param => param.id === id)?.default ?? fallback);
        return { ...previous, model: preferred.model, steps: defaultNumber('steps', 20), cfg: defaultNumber('cfgscale', 7) };
      });
    } catch (e) { if (mounted.current) { setError(errorText(e)); setConnected(false); } }
    finally { if (mounted.current) setConnecting(false); }
  }, [client, loadCloudCapabilities, acceptBackendStatus]);

  useEffect(() => {
    mounted.current = true;
    void connect();
    return () => { mounted.current = false; polishAbort.current?.abort(); socket.current?.close(); };
  }, [connect]);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      client.status().then(value => { if (!cancelled) acceptBackendStatus(value); }).catch(() => { /* Generation transport reports failures separately. */ });
    }, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [connected, client, acceptBackendStatus]);

  const setGeometry = useCallback((ratio: RatioId, resolution: ResolutionId, useReferences = true) => {
    setSettings(previous => ({ ...previous, ratio, resolution, ...(cloudModel ? cloudDimensions(cloudModel, ratio, resolution) : dimensions(ratio, resolution, useReferences ? references[0] : undefined)) }));
  }, [references, cloudModel]);

  const pendingReads = useRef(Promise.resolve());
  const addReferences = useCallback((files: FileList | File[]) => {
    const batch = Array.from(files);
    const max = cloudModel ? referenceLimit(cloudModel) : config.maxReferences ?? 3;
    function validate(existing: ReferenceImage[]) {
      if (batch.length + existing.length > max) throw new Error(`最多添加 ${max} 张参考图。`);
      checkImageBatch(batch, existing.map(reference => reference.dataUrl));
    }
    pendingReads.current = pendingReads.current.then(async () => {
      setError('');
      validate(references);
      const additions: ReferenceImage[] = [];
      for (const file of batch) additions.push(await readReferenceImage(file));
      setReferences(existing => {
        validate(existing);
        const next = [...existing, ...additions];
        if (!cloudModel) setSettings(previous => previous.ratio === 'smart'
          ? { ...previous, ...dimensions('smart', previous.resolution, next[0]) } : previous);
        return next;
      });
    }).catch(e => setError(errorText(e)));
    return pendingReads.current;
  }, [config.maxReferences, references, cloudModel, setReferences]);

  const appendReferences = (batch: ReferenceImage[]) => {
    const latest = current.current;
    let isFirstReference = false;
    const saved = setReferences(previous => {
      if (previous.length + batch.length > latest.maxReferences) throw new Error(`当前最多使用 ${latest.maxReferences} 张参考图，请减少选择或移除已有参考图。`);
      const next = [...previous, ...batch];
      checkImageBatch([], next.map(item => item.dataUrl));
      isFirstReference = previous.length === 0;
      return next;
    });
    if (!latest.cloudModel && latest.settings.ratio === 'smart' && isFirstReference && batch.length) {
      setSettings(previous => ({...previous, ...dimensions('smart', previous.resolution, batch[0])}));
    }
    return saved;
  };
  const appendReference = (reference: ReferenceImage) => appendReferences([reference]);

  const removeReference = (id: string) => reorderReferences(references.filter(image => image.id !== id));
  const reorderReferences = (next: ReferenceImage[]) => {
    setReferences(next);
    if (!cloudModel && settings.ratio === 'smart') setSettings(previous => ({ ...previous, ...dimensions('smart', previous.resolution, next[0]) }));
  };

  const selectModel = (model: string) => {
    setCloudModelId(null);
    const defaults = modelDefaults(model, config);
    const defaultNumber = (id: string, fallback: number) => Number(defaults[id] ?? params.find(param => param.id === id)?.default ?? fallback);
    setSettings(previous => ({ ...previous, ...(cloudModelId ? { outputFormat: 'png' as const, ratio: '1:1', resolution: '1K', ...dimensions('1:1', '1K'), quality: '' } : {}), model, steps: defaultNumber('steps', 20), cfg: defaultNumber('cfgscale', 7) }));
  };
  const selectCloudModel = (id: string) => {
    const model = cloud.capabilities?.models.find(item => item.id === id);
    if (!model) return;
    setCloudModelId(id);
    const ratio = model.ratios.includes('1:1') ? '1:1' : model.ratios[0];
    const resolution = model.resolutions[0];
    setSettings(previous => ({ ...previous, outputFormat: model.formats?.[0] ?? 'png', transparentBackground: false, svgTransparent: false, ratio, resolution, ...cloudDimensions(model, ratio, resolution), count: Math.min(previous.count, model.maxImages), quality: model.qualities.includes('medium') ? 'medium' : model.qualities[0] ?? '' }));
  };
  const selectLocal = () => {
    setCloudModelId(null);
    setSettings(previous => ({ ...previous, outputFormat: 'png', ratio: '1:1', resolution: '1K', ...dimensions('1:1', '1K'), count: Math.min(4, previous.count) }));
  };

  const updateJob = (patch: Partial<Job>) => {
    if (!activeJob.current) return;
    activeJob.current = mergeJobProgress(activeJob.current, patch);
    setJob(activeJob.current);
  };

  const generate = async (includeReferences: boolean, branch?: {id:string; prompt:string; references:ReferenceImage[]; settings:GenerationSettings}) => {
    if (submitLock.current) { if (branch) throw new Error('上一条请求正在准备。'); return; }
    const input = {...(branch ?? { prompt: resolveMentions(prompt, references), references, settings })};
    const originalPrompt = input.prompt;
    const snapshot = generationContext.current;
    let accepted = false;
    const applyDefaultAfterSubmission = () => {
      if (branch || accepted) return;
      accepted = true;
      const latest = current.current;
      if (!latest.presets[0] || latest.settings !== settings || latest.cloudModelId !== cloudModelId) return;
      try { latest.applyPreset(latest.presets[0]); }
      catch (e) { setError(`下次生成的默认配置未应用：${errorText(e)}`); }
    };
    setError('');
    if (socket.current && socket.current.readyState < WebSocket.CLOSING) {
      if (branch) throw new Error('当前任务仍在运行。');
      return;
    }
    try {
      submitLock.current = true;
      if (!branch && references.length < minReferences) throw new Error(`请再添加 ${minReferences-references.length} 张参考图。`);
      if (!connected) throw new Error('请先连接图像服务。');
      // Validate selected generation parameters BEFORE a billable polish request.
      if (cloudModel) buildCloudRequest(cloudModel, input.settings, includeReferences ? 'edit' : 'generate', input.prompt, includeReferences ? input.references : [], Boolean(cloud.capabilities?.configured));
      else {
        if (!backendReady || !localReady) throw new Error('本地图像服务尚未就绪。');
        if (configurationError) throw new Error(configurationError);
        buildGenerationRequest(input.settings, input.prompt, includeReferences ? input.references : [], paramsRef.current, configRef.current);
      }
      if (needsAutoPolish(input.prompt) && (branch || appliedPolish.current?.prompt !== prompt || appliedPolish.current?.references !== references)) {
        setPolishing(true);
        const controller = new AbortController(); polishAbort.current = controller;
        const refs = includeReferences ? input.references : [];
        const value = await client.request<PolishResult>('PolishStudioPrompt', {
          request_id: createId(), scope: 'general', prompt: input.prompt, facts: '',
          width: input.settings.width, height: input.settings.height, aspect_ratio: input.settings.ratio,
          reference_count: refs.length, reference_images: refs.map(ref => ref.dataUrl),
        }, controller.signal);
        if (!mounted.current || controller.signal.aborted) return;
        const latest = generationContext.current;
        if (current.current.cloudModelId !== cloudModelId || (!branch &&
            (latest.prompt !== snapshot.prompt || latest.references !== snapshot.references || latest.settings !== snapshot.settings))) {
          throw new Error('提示词、参考图或生成设置已变化，本次未提交生图。请按当前内容重新生成。');
        }
        if (!validPolishResult(value)) throw new Error('自动润色结果不完整，本次未提交生图。');
        if (value.blocking_questions?.length) throw new Error(`请补充后再生成：${value.blocking_questions.join('；')}`);
        input.prompt = value.prompt;
        setPolishing(false); polishAbort.current = null;
      }
      if (cloudModel) {
        const request = buildCloudRequest(cloudModel, input.settings, includeReferences ? 'edit' : 'generate', input.prompt, includeReferences ? input.references : [], Boolean(cloud.capabilities?.configured));
        request.original_prompt = originalPrompt;
        if (branch) request.request_id = branch.id;
        await cloud.generate(request, applyDefaultAfterSubmission);
        return;
      }
      if (!backendReady) throw new Error('图像服务尚未就绪，请稍后刷新连接。');
      if (!localReady) throw new Error('模型组件正在下载或尚未就绪，请稍后刷新连接。');
      if (configurationError) throw new Error(configurationError);
      const request = buildGenerationRequest(input.settings, input.prompt, includeReferences ? input.references : [], paramsRef.current, configRef.current);
      const newJob: Job = { id: branch?.id ?? createId(), started: Date.now(), requested: input.settings.count, completed: 0, phase: 'connecting', source: 'local' };
      request.studio_task_id = newJob.id;
      request.extra_metadata = {...(request.extra_metadata as Record<string, unknown>), studio_original_prompt: originalPrompt};
      activeJob.current = newJob; setJob(newJob);
      const completedIndices = new Set<number>();
      socket.current = client.generate(request, message => {
        if (!mounted.current) return;
        if (message.studio_cancelled) {
          updateJob({ phase: 'interrupted', queue: undefined, percent: undefined, error: undefined });
          socket.current?.close(); return;
        }
        if (message.error) {
          updateJob({ phase: 'error', queue: undefined, error: message.error }); setError(message.error);
          socket.current?.close();
          return;
        }
        if (message.studio_queue && activeJob.current) updateJob(queueJobPatch(activeJob.current, message.studio_queue));
        if (message.studio_queue || message.gen_progress || message.image) applyDefaultAfterSubmission();
        if (message.status || message.backend_status) {
          setStatus(message);
          if (activeJob.current?.queue?.state !== 'queued' && activeJob.current?.phase !== 'stopping' && !['complete', 'error', 'interrupted'].includes(activeJob.current?.phase ?? '')) {
            if (message.status?.loading_models || message.backend_status?.any_loading) updateJob({ phase: 'loading' });
            else if (message.status?.live_gens) updateJob({ phase: 'generating' });
            else if (message.status?.waiting_gens || message.status?.waiting_backends) updateJob({ phase: 'queued' });
          }
        }
        if (message.gen_progress && activeJob.current && !['stopping', 'complete', 'error', 'interrupted'].includes(activeJob.current.phase)) {
          updateJob(localProgress(activeJob.current, message.gen_progress));
        }
        if (message.image && Number(message.batch_index) >= 0) {
          const index = Number(message.batch_index);
          completedIndices.add(index);
          const artwork = parseArtwork(message.image, message.metadata, client.user, client.appendUser);
          artwork.id = `${newJob.id}-${index}`; artwork.current = true; artwork.batchIndex = index;
          artwork.taskId = message.studio_task_id ?? newJob.id; artwork.source = 'local';
          artwork.ownerId = message.studio_owner_id; artwork.ownerEmail = message.studio_owner_email; artwork.ownerName = message.studio_owner_name;
          artwork.prompt = originalPrompt;
          artwork.generationPrompt = input.prompt !== originalPrompt ? input.prompt : undefined; artwork.width ??= input.settings.width; artwork.height ??= input.settings.height;
          artwork.model ??= input.settings.model; artwork.steps ??= input.settings.steps;
          artwork.generatedAt = new Date(newJob.started).toISOString();
          artwork.duration = (Date.now() - newJob.started) / 1000;
          setHistory(previous => [artwork, ...previous.filter(item => item.url !== artwork.url)]);
          updateJob({ completed: completedIndices.size, percent: Math.min(.98, completedIndices.size / newJob.requested * .98) });
        }
        if (message.discard_indices) {
          for (const index of message.discard_indices) completedIndices.delete(index);
          setHistory(previous => previous.filter(item => !item.id.startsWith(newJob.id) || !message.discard_indices?.includes(item.batchIndex ?? -1)));
          updateJob({ completed: completedIndices.size });
        }
        if (message.socket_intention === 'close') {
          const phase = activeJob.current?.phase === 'stopping' ? 'interrupted' : completedIndices.size >= newJob.requested ? 'complete' : 'error';
          updateJob({ phase, queue: undefined, percent: phase === 'complete' ? 1 : undefined,
            error: phase === 'error' ? `请求已结束，返回 ${completedIndices.size}/${newJob.requested} 张图像。请检查服务状态。` : undefined });
          socket.current?.close();
        }
      }, intentional => {
        if (!mounted.current) return;
        const phase = activeJob.current?.phase;
        if (!intentional && phase && !['complete', 'error', 'interrupted'].includes(phase)) {
          updateJob({ phase: phase === 'stopping' ? 'interrupted' : 'error', error: phase === 'stopping' ? undefined : '连接已关闭，结果可能未知。请刷新创作记录确认。' });
        }
        socket.current = null;
      });
    } catch (e) { if (branch) throw e; if (mounted.current) setError(e instanceof DOMException && e.name === 'AbortError' ? '已取消自动润色，未提交生图。' : errorText(e)); }
    finally { submitLock.current = false; polishAbort.current = null; if (mounted.current) setPolishing(false); }
  };

  const stop = async () => {
    if (polishAbort.current) { polishAbort.current.abort(); return; }
    if (displayJob?.source === 'cloud') { cloud.stopWaiting(); return; }
    updateJob({ phase: 'stopping' });
    try {
      const result = await client.interrupt(activeJob.current?.id);
      if (result.success && result.studio_cancelled && result.studio_task_id === activeJob.current?.id) { updateJob({ phase: 'interrupted', queue: undefined, percent: undefined, error: undefined }); socket.current?.close(); }
    }
    catch (e) { setError(`停止请求未确认：${errorText(e)}`); }
  };

  const hideTask = async (taskId: string, retainForAudit = false) => {
    await client.hideTask(taskId);
    if (retainForAudit) {
      if (activeJob.current?.id === taskId) { activeJob.current = null; setJob(null); }
      await refreshHistory();
      return;
    }
    hiddenTasks.current.add(taskId);
    setHistory(previous => previous.filter(item => item.taskId !== taskId));
    cloud.dismissTask(taskId);
    if (activeJob.current?.id === taskId) { activeJob.current = null; setJob(null); }
  };

  const reuse = async (artwork: Artwork, signal: AbortSignal) => {
    const cloudChoice = cloud.capabilities?.models.find(model => model.id === currentCloudModel(artwork.model ?? ''));
    if ((artwork.source === 'cloud' && !cloudChoice) ||
        (!cloudChoice && artwork.model && !models.some(model => model.name === artwork.model))) {
      throw new Error('原任务模型暂不可用，请刷新连接后重试。');
    }
    const restored = artwork.taskId ? await restoreTaskReferences(artwork.taskId, signal) : [];
    if (signal.aborted || !mounted.current) return;
    let expected = 0;
    let local: Record<string, unknown> = {}, extra: Record<string, unknown> = {};
    try {
      const meta = JSON.parse(artwork.metadata ?? '{}');
      local = meta.sui_image_params ?? {};
      extra = meta.sui_extra_data ?? {};
      expected = meta.studio_cloud?.reference_count ?? JSON.parse(String(extra.studio_reference_dimensions ?? '[]')).length;
    } catch { /* Legacy images may lack generation metadata. */ }
    if (restored.length && expected > restored.length) throw new Error('任务参考原图不完整，请检查原图记录后再试。');
    const cloudDraft = cloudChoice && cloudArtworkSettings(artwork, cloudChoice, settings);
    const editing = restored.length > 0 || expected > 0 || cloudDraft?.operation === 'edit';
    setDraft({ prompt: bindMentions(artwork.prompt, restored), references: restored, minReferences:editing && !restored.length ? 1 : 0 });
    setError(editing && !restored.length ? '此任务未保存参考原图，请重新添加后提交。' : '');
    setCloudModelId(cloudChoice?.id ?? null);
    setSettings(cloudDraft?.settings ?? {
      ...settings, outputFormat: 'png', model: artwork.model ?? settings.model,
      ratio: typeof extra.studio_requested_ratio === 'string' ? extra.studio_requested_ratio : 'custom',
      resolution: typeof extra.studio_requested_resolution === 'string' ? extra.studio_requested_resolution : '1K',
      width: artwork.width ?? settings.width, height: artwork.height ?? settings.height,
      seed: artwork.seed ?? '-1', steps: artwork.steps ?? settings.steps,
      cfg: typeof local.cfgscale === 'number' ? local.cfgscale : Number(modelDefaults(artwork.model ?? settings.model, config).cfgscale ?? 7),
      count: typeof local.images === 'number' ? local.images : 1,
    });
  };

  return { client, connected, connecting, error, setError, historyError, status, params, models, config, configurationError, backendReady, localReady,
    ready: connected && presetsInitialized && (cloudModelId !== null ? Boolean(cloudModel && cloud.capabilities?.configured) : Boolean(settings.model) && backendReady && localReady && !configurationError),
    presetControls: {presets, presetsLoaded: presetsRead, initialized: presetsInitialized, busy: presetBusy, error: presetError, read: readPresets, change: changePreset, apply: applyPreset, cloudModelId},
    settings, setSettings, references, prompt, setPrompt, applyPolishedPrompt, minReferences, setTemplate, draftReady, draftError, history, job: displayJob, loadingHistory, polishing,
    cloudModel, localPolicy, cloudModels: cloud.capabilities?.models ?? [], cloudConfigured: Boolean(cloud.capabilities?.configured), cloudCapabilityError: cloud.capabilityError, cloudTasks: cloud.tasks,
    cloudAccount: cloud.account, accountLoading: cloud.accountLoading, accountError: cloud.accountError, refreshAccount: cloud.loadAccount, creditQuote,
    connect, refreshHistory, hideTask, setGeometry, addReferences, appendReference, appendReferences, maxReferences: current.current.maxReferences,
    removeReference, reorderReferences, selectModel, selectCloudModel, selectLocal, generate, stop, reuse,
    modes: availableModes(models, config),
  };
}

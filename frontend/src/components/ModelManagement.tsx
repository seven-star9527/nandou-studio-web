import { useState, type FormEvent } from 'react';
import { formatCredits } from '../credit-contract';
import type { CreditUsage } from '../types';
import type { ModelEntry, Person } from './admin-data';
import { VIDEO_INPUTS, type VideoInput } from '../video-studio';
import './model-management.css';

const choices = { resolutions:'分辨率', ratios:'比例', qualities:'画质', operations:'操作', formats:'输出格式', inputs:'输入方式' } as const;
const numbers = {maxImages:'最多生成张数', maxReferences:'最多参考图', maxSide:'最长边（像素）', maxSteps:'最大步数', maxSeconds:'时长上限（秒）'} as const;
const modelPriority: Record<string, number> = { 'gpt-image-2.6-flare': 0, 'gpt-image-2.6-sunburst': 1 };
const displayChoice = (item: string) => (VIDEO_INPUTS[item as VideoInput] ?? {generate:'生图',edit:'编辑',auto:'自动',low:'低',medium:'中',high:'高',xhigh:'超高'}[item] ?? item.toUpperCase());
const providerLabel: Record<string, string> = {apimart:'APIMart', ark:'火山方舟', minimax:'MiniMax 国际', 'minimax-cn':'MiniMax 国内', higgsfield:'Higgsfield'};

function ModelForm({entry, save, busy}: {entry:ModelEntry; save:(data:object)=>void; busy:boolean}) {
  const {supported,policy,video} = entry;
  const [value,setValue] = useState(policy);
  const invalid = video && (!value.inputs?.length || !value.resolutions?.length || !value.ratios?.length);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (video) {
      if (!invalid) save({id: value.id, revision: video.revision, policy: {enabled:value.enabled,
        max_seconds:value.maxSeconds, inputs:value.inputs, ratios:value.ratios, resolutions:value.resolutions}});
      return;
    }
    const {id, name: _name, kind: _kind, ...fields} = value;
    save({action:'save-model',model:id,policy:fields});
  };
  return <form className="model-management-form" aria-labelledby="admin-model-name" method="post" onSubmit={submit}>
    <div className="admin-model-heading"><div><h2 id="admin-model-name">{policy.name}</h2>
      {video && <p className="admin-muted">{providerLabel[video.provider] ?? video.provider} · {video.configured ? 'API 已配置' : 'API 待配置'}</p>}</div>
      <label><input type="checkbox" checked={value.enabled ?? true} onChange={e=>setValue({...value,enabled:e.target.checked})}/> 向用户开放</label>
    </div>
    <div className="admin-model-parameters">{Object.entries(choices).map(([raw,label])=>{
      const key = raw as keyof typeof choices;
      return !!supported[key]?.length && <fieldset key={key}><legend>{label}</legend><div className="model-management-options">
        {supported[key].map(option=><label key={option}><input type="checkbox" checked={value[key]?.includes(option) ?? false}
          onChange={e=>setValue({...value,[key]:e.target.checked ? [...(value[key] ?? []),option] : value[key]?.filter(item=>item!==option)})}/> {displayChoice(option)}</label>)}
      </div></fieldset>;
    })}</div>
    {supported.exactSize && <label><input type="checkbox" checked={value.exactSize ?? false} onChange={e=>setValue({...value,exactSize:e.target.checked})}/> 允许自定义尺寸</label>}
    <div className="model-management-options">{Object.entries(numbers).map(([raw,label])=>{
      const key = raw as keyof typeof numbers;
      return supported[key] !== undefined && (!video || key === 'maxSeconds') && <label className="model-management-field" key={key}>{label}<input type="number" required min={key==='maxReferences'?0:key==='maxSide'?64:key==='maxSeconds'?4:1} max={supported[key]} value={Number.isNaN(value[key]) ? '' : value[key]} onChange={e=>setValue({...value,[key]:e.target.valueAsNumber})}/></label>;
    })}</div>
    {invalid && <p className="admin-muted" role="status">分辨率、比例和输入方式各需保留一项。</p>}
    <button className="primary-button" type="submit" disabled={busy || Boolean(invalid)}>保存模型</button>
  </form>;
}

export function LimitForm({person,models,save,busy}: {person:Person; models:ModelEntry[]; save:(data:object)=>void; busy:boolean}) {
  const fields = (key: string, quota?: CreditUsage) => <><label className="model-management-field">总限额<input name={`${key}:total`} inputMode="decimal" pattern="[0-9]+([.][0-9]{1,8})?" defaultValue={quota?.total ?? ''} placeholder="不限"/></label>
    <label className="model-management-field">日限额<input name={`${key}:daily`} inputMode="decimal" pattern="[0-9]+([.][0-9]{1,8})?" defaultValue={quota?.daily ?? ''} placeholder="不限"/></label></>;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const read = (key:string) => Object.fromEntries(['total','daily'].map(k=>[k,data.get(`${key}:${k}`) || null]));
    save({action:'save-limits',account:person.id,limits:{...read('account'),models:Object.fromEntries(models.map(({policy:m})=>[m.id,read(m.id)]))}});
  };
  return <form className="model-management-form" onSubmit={submit}>
    <div className="admin-limit-fields">{fields('account',person.quota)}</div>
    <p className="admin-muted">已用 {formatCredits(person.quota.used)} · 今日 {formatCredits(person.quota.usedToday)} · 在途 {formatCredits(person.quota.pending)} 积分</p>
    {!!models.length && <details className="admin-model-limits"><summary>设置单模型限额</summary>
      {models.map(({policy:model})=><fieldset key={model.id}><legend>{model.name}</legend><div className="admin-limit-fields">{fields(model.id,person.quota.models[model.id])}</div></fieldset>)}
    </details>}
    <button className="primary-button" type="submit" disabled={busy}>保存限额</button>
  </form>;
}

export default function ModelManagement({ models, version, save, busy }: {
  models: ModelEntry[]; version: number; save: (payload: object) => void; busy: boolean;
}) {
  const [model, setModel] = useState('');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const visible = models.filter(({policy}) => !query || (policy.name + ' ' + policy.id).toLowerCase().includes(query))
    .sort((a, b) => (modelPriority[a.policy.id] ?? 2) - (modelPriority[b.policy.id] ?? 2));
  const selected = visible.find(({policy}) => policy.id === model) ?? visible[0];
  return <div className="admin-model-columns">
    <div className="admin-panel admin-model-list">
      <input className="admin-search" type="search" aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)} />
      {!visible.length && <p className="admin-empty">{query ? '没有匹配的模型' : '暂无模型'}</p>}
      {visible.map(({policy}) => <button key={policy.id} type="button" className="admin-model-option" aria-pressed={policy.id === selected?.policy.id}
        disabled={busy} onClick={() => setModel(policy.id)}>
        <span>{policy.name}</span><small className={policy.enabled === false ? 'admin-muted' : 'admin-positive'}>{policy.enabled === false ? '已关闭' : '已开放'}</small>
      </button>)}
    </div>
    {selected && <section className="admin-panel admin-inspector" aria-labelledby="admin-model-name">
      <ModelForm key={selected.policy.id + ':' + version} entry={selected} save={save} busy={busy} />
    </section>}
  </div>;
}

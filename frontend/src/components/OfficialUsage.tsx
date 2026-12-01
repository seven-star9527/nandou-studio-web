import { useState } from 'react';
import { time, useAdminQuery } from './admin-data';

interface Report {
  keys: { key: string; tasks: number; pending: number; usd: number }[];
  tasks: { id: string; key: string; model: string; at: string; tokens: number | null; usd: number | null }[];
}

const dollars = (value: number | null) => value === null ? '待核对' : value.toLocaleString('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 5,
});

export default function OfficialUsage() {
  const { data, loading, error, refresh } = useAdminQuery<Report>('admin/official-usage');
  const [selected, setSelected] = useState('');
  const tasks = data?.tasks.filter(task => !selected || task.key === selected) ?? [];
  return <>
    <div className="admin-panel-head admin-toolbar">
      <div className="official-key-list">
        <button type="button" className="quiet-button" aria-pressed={!selected} onClick={() => setSelected('')}>全部任务</button>
        {data?.keys.map(key => <button type="button" key={key.key} className="quiet-button" aria-pressed={selected === key.key} onClick={() => setSelected(key.key)}>
          {key.key} · {key.tasks} 笔 · {key.pending === key.tasks && key.tasks ? '待核对' : dollars(key.usd)}
          {key.pending > 0 && key.pending < key.tasks ? `（另有 ${key.pending} 笔待核对）` : ''}
        </button>)}
      </div>
      <div className="admin-toolbar">
        <a className="admin-text-button" href="https://platform.openai.com/settings/organization/billing/overview" target="_blank" rel="noopener noreferrer">官方账单 ↗</a>
        <button type="button" className="quiet-button" disabled={loading} onClick={() => void refresh()}>刷新官方用量</button>
      </div>
    </div>
    {loading && <p className="admin-panel-note" role="status">正在读取官方用量…</p>}
    {error && <p className="admin-panel-note" role="alert">{error}</p>}
    <div className="admin-table-scroll" role="region" tabIndex={0} aria-label="OpenAI 官方用量" aria-busy={loading}>
      <table className="admin-table"><caption className="sr-only">OpenAI 官方用量</caption>
        <thead><tr><th scope="col">任务 / 模型</th><th scope="col">时间</th><th scope="col">Key</th><th scope="col" className="numeric">Token</th><th scope="col" className="numeric">估算费用</th></tr></thead>
        <tbody>{tasks.map(task => <tr key={task.id}><th scope="row">{task.model}<small>{task.id}</small></th><td>{time(task.at)}</td><td>{task.key}</td><td className="numeric">{task.tokens?.toLocaleString() ?? '—'}</td><td className="numeric">{dollars(task.usd)}</td></tr>)}</tbody>
      </table>
      {data && !tasks.length && <p className="admin-empty">暂无官方生图记录</p>}
    </div>
    <p className="admin-panel-note">美元费用按回执用量和标准单价估算，可通过官方账单核对。</p>
  </>;
}

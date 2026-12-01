import { useState } from 'react';
import { formatCredits } from '../credit-contract';
import GlassTabs from './GlassTabs';
import OfficialUsage from './OfficialUsage';
import { metric, time, type UsageOverview, type UsageTask } from './admin-data';
import PermanentDeleteDialog, { canPurgeStatus } from './PermanentDeleteDialog';

const taskStates: Record<string, string> = {
  queued: '排队中', processing: '生成中', generating: '生成中', complete: '已完成',
  completed: '已完成', succeeded: '已完成', failed: '失败', cancelled: '已取消',
  canceled: '已取消', delivery_pending: '等待交付', submitting: '提交中',
  submitted: '已提交', outcome_unknown: '待核对', interrupted: '已中断',
};

export default function AdminUsage({ data, loading, refresh }: {
  data?: UsageOverview; loading: boolean; refresh: () => void;
}) {
  const [view, setView] = useState<'tasks' | 'official'>('tasks');
  const [search, setSearch] = useState('');
  const [purging, setPurging] = useState<UsageTask>();
  const query = search.trim().toLowerCase();
  const tasks = data?.tasks.filter(task => !query || `${task.owner_name} ${task.owner_email} ${task.model ?? ''} ${task.id}`.toLowerCase().includes(query)) ?? [];
  const summary = data?.summary;

  return <>
    <div className="admin-metrics">
      <div className="admin-metric"><span>实际消耗积分</span><strong>{formatCredits(summary?.credits)}</strong></div>
      <div className="admin-metric"><span>已交付图片</span><strong>{metric(summary?.images)}</strong></div>
      <div className="admin-metric"><span>任务总数</span><strong>{metric(summary?.tasks)}</strong></div>
      <div className="admin-metric"><span>账号总数</span><strong>{metric(summary?.users)}</strong></div>
    </div>
    <div className="admin-panel">
      <div className="admin-panel-head">
        <GlassTabs className="usage-tabs" aria-label="用量范围">
          <button type="button" className={view === 'tasks' ? 'selected' : ''} aria-pressed={view === 'tasks'} onClick={() => setView('tasks')}>任务明细</button>
          <button type="button" className={view === 'official' ? 'selected' : ''} aria-pressed={view === 'official'} onClick={() => setView('official')}>OpenAI 官方用量</button>
        </GlassTabs>
        {view === 'tasks' && <input className="admin-search" type="search" value={search} aria-label="搜索姓名、邮箱、模型或任务" placeholder="搜索姓名、邮箱、模型或任务" onChange={event => setSearch(event.target.value)} />}
      </div>
      {view === 'official' ? <OfficialUsage /> : <>
        <div className="admin-table-scroll" role="region" tabIndex={0} aria-label="任务明细" aria-busy={loading}>
          <table className="admin-table"><caption className="sr-only">全账号任务使用明细</caption>
            <thead><tr><th scope="col">账号 / 任务</th><th scope="col">模型</th><th scope="col">任务状态</th><th scope="col" className="numeric">交付 / 请求</th><th scope="col" className="numeric">用时</th><th scope="col" className="numeric">实际积分</th><th scope="col">开始时间</th><th scope="col">操作</th></tr></thead>
            <tbody>{tasks.map(task => <tr key={task.id}>
              <th scope="row">{task.owner_name || (task.owner_role === 'admin' ? '管理员' : '待绑定姓名')}<small>{task.owner_email}</small><small>{task.id}</small></th>
              <td>{task.model ?? '模型待记录'}</td>
              <td><span className={['complete', 'completed', 'succeeded'].includes(task.status) ? 'admin-positive' : ''}>{taskStates[task.status] ?? task.status}</span>
                {task.purged_at ? <small>{task.purge_finished_at ? '作品已永久删除' : '文件删除未完成'}</small> : task.hidden_at && <small>用户已移除 · {time(task.hidden_at)}</small>}</td>
              <td className="numeric">{metric(task.completed)} / {metric(task.requested)}</td>
              <td className="numeric">{typeof task.seconds === 'number' ? metric(task.seconds, 1) + ' 秒' : '—'}</td>
              <td className="numeric">{formatCredits(task.credits)}</td><td>{time(task.started_at)}</td>
              <td>{!task.purge_finished_at && canPurgeStatus(task.status) && <button type="button" className="admin-text-button"
                onClick={() => setPurging(task)} aria-label={`永久删除作品 ${task.id}`}>{task.purged_at ? '重试删除' : '永久删除作品'}</button>}</td>
            </tr>)}</tbody>
          </table>
          {data && !tasks.length && <p className="admin-empty">{query ? '没有匹配的记录' : '暂无任务记录'}</p>}
        </div>
        <p className="admin-panel-note">实际积分按任务记录汇总，待回填费用显示为「—」。</p>
      </>}
    </div>
    {purging && <PermanentDeleteDialog taskId={purging.id} description={`${purging.owner_name || purging.owner_email || '当前记录'} · ${purging.id}`}
      close={() => setPurging(undefined)} complete={refresh} />}
  </>;
}

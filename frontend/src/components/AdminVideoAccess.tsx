import { useState } from 'react';
import GlassTabs from './GlassTabs';

export interface VideoAccessChange { id: string; enabled: boolean; revision: number }
interface VideoMember extends Omit<VideoAccessChange, 'enabled'> { name: string; email: string; role: string; hosted: number; enabled: number }
export interface VideoAccessList { available: boolean; members: VideoMember[] }

const filters = [{ id: 'all', label: '全部' }, { id: 'enabled', label: '已开放' }, { id: 'disabled', label: '未开放' }] as const;
type Filter = (typeof filters)[number]['id'];

export default function AdminVideoAccess({ data, version, busy, save }: {
  data: VideoAccessList; version: number; busy: boolean; save: (changes: VideoAccessChange[]) => Promise<void>;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [draft, setDraft] = useState<{ version: number; values: Record<string, boolean> }>({ version, values: {} });
  const pending = draft.version === version ? draft.values : {};
  const opened = data.members.filter(member => member.enabled).length;
  const query = search.trim().toLowerCase();
  const visible = data.members.filter(member => (filter === 'all' || Boolean(member.enabled) === (filter === 'enabled'))
    && `${member.name} ${member.email}`.toLowerCase().includes(query));
  const changes = data.members.flatMap(({ id, revision }) => id in pending ? [{ id, revision, enabled: pending[id] }] : []);

  return <section className="admin-panel admin-video-access" aria-labelledby="video-members-title">
    <div className="admin-panel-head">
      <div><h2 id="video-members-title">成员名单</h2><p className="admin-muted">已开放 {opened} / {data.members.length} 人</p></div>
      <div className="admin-toolbar">
        <input className="admin-search" type="search" aria-label="搜索成员姓名或邮箱" placeholder="搜索姓名或邮箱" value={search} onChange={event => setSearch(event.target.value)} />
        <GlassTabs className="usage-tabs segmented" role="group" aria-label="按开放状态筛选">
          {filters.map(({id, label}) => <button key={id} type="button" aria-pressed={filter === id}
            className={filter === id ? 'selected' : ''} onClick={() => setFilter(id)}>{label}</button>)}
        </GlassTabs>
      </div>
    </div>
    <form onSubmit={event => {
      event.preventDefault();
      if (!busy && changes.length) void save(changes);
    }}>
      <div className="admin-table-scroll" role="region" tabIndex={0} aria-labelledby="video-members-title">
        <table className="admin-table admin-video-table"><caption className="sr-only">成员视频创作权限</caption>
          <thead><tr><th scope="col">成员</th><th scope="col">状态</th><th scope="col">允许视频创作</th></tr></thead>
          <tbody>{visible.map(member => {
            const name = member.name || member.email;
            const enabled = Boolean(member.enabled);
            const checked = pending[member.id] ?? enabled;
            const state = checked !== enabled ? checked ? '待开放' : '待收回' : enabled ? '已开放' : '未开放';
            return <tr key={member.id} data-selected={checked !== enabled || undefined}>
              <th scope="row">{name}{member.name && member.email && <small>{member.email}</small>}
                {Boolean(member.hosted) && <small>南斗工作台</small>}{member.role === 'admin' && <small>管理员</small>}</th>
              <td className={enabled && checked ? 'admin-positive' : 'admin-muted'}>{state}</td>
              <td><label className="admin-video-checkbox"><input type="checkbox" checked={checked} disabled={busy}
                onChange={event => {
                  const next = { ...pending };
                  if (event.target.checked === enabled) delete next[member.id];
                  else next[member.id] = event.target.checked;
                  setDraft({ version, values: next });
                }} /><span className="sr-only">允许 {name} 使用视频创作{member.name && member.email ? `（${member.email}）` : ''}</span></label></td>
            </tr>;
          })}</tbody>
        </table>
        {!visible.length && <p className="admin-empty">没有匹配的成员。南斗工作台成员首次进入 Studio 后会出现在名单中。</p>}
      </div>
      <footer className="admin-panel-head admin-video-footer">
        <div><p>{data.available ? '新成员默认未开放。收回权限后，成员无法查看或下载历史视频。' : '可预先配置名单，视频服务启用后生效。'}</p>
          <span className="admin-muted" role="status">{changes.length ? `${changes.length} 项待保存` : ''}</span></div>
        <div className="admin-toolbar">
          {changes.length > 0 && <button className="quiet-button" type="button" disabled={busy} onClick={() => setDraft({ version, values: {} })}>撤销更改</button>}
          <button className="primary-button" type="submit" disabled={busy || !changes.length}>保存权限</button>
        </div>
      </footer>
    </form>
  </section>;
}

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { authRequest } from '../auth';
import { formatCredits } from '../credit-contract';
import { useModalDialog } from '../useModalDialog';
import { metric, time, type ManagementData, type UsageUser } from './admin-data';
import Icon from './Icon';
import ModalPortal from './ModalPortal';
import { LimitForm } from './ModelManagement';

interface CredentialResult { initial_password: string; code: string; expires_at: number; email?: string }
type UserAction = 'create' | 'reset-all' | { kind: 'password' | 'quota'; user: UsageUser };
type PolicySave = (payload: object, success?: string) => Promise<boolean>;
const nameOf = (user: UsageUser) => user.name || (user.role === 'admin' ? '管理员' : user.email);

function UserDialog({ title, close, busy, children }: { title: string; close: () => void; busy: boolean; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const dismiss = () => { if (!busy) close(); };
  useModalDialog(true, ref, dismiss);
  return <ModalPortal><div className="modal-backdrop" onClick={dismiss}><section ref={ref} tabIndex={-1} className="scene-dialog modal admin-action-dialog" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
    <header className="modal-heading"><h2>{title}</h2><button type="button" className="icon-button" disabled={busy} aria-label="关闭" onClick={dismiss}><Icon name="close" /></button></header>
    {children}
  </section></div></ModalPortal>;
}

function CredentialDialog({ user, close, created }: { user?: UsageUser; close: () => void; created: (email: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CredentialResult>();
  const resetCode = useRef<HTMLInputElement>(null);
  useEffect(() => { if (result) resetCode.current?.focus(); }, [result]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || result) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const response = user ? await authRequest<CredentialResult>('admin/password-reset', { account: user.id })
        : await authRequest<CredentialResult>('admin/users', { name: fields.get('name'), email: fields.get('email') });
      setResult(response);
      if (response.email && !user) created(response.email);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认操作结果，请刷新账号列表。');
    } finally { setBusy(false); }
  }
  return <UserDialog title={user ? '重置密码' : '添加用户'} close={close} busy={busy}>
    <p role="status" className={result ? 'admin-panel-note' : 'sr-only'}>{result && <>
      {user ? '旧密码和登录会话已失效。' : `已创建 ${result.email}。`}请私下把初始密码 <code>{result.initial_password}</code> 和重置码交给用户。重置码有效期至 {time(result.expires_at)}。
    </>}</p>
    {result ? <><label className="form-field">一次性重置码<input ref={resetCode} readOnly value={result.code} onFocus={event => event.currentTarget.select()} /></label>
      <div className="admin-action-footer"><button className="primary-button" type="button" onClick={close}>完成</button></div></>
    : <form method="post" onSubmit={event => void submit(event)}>
      {user ? <p>为 {user.email} 生成一次性重置码。旧密码和登录会话会立即失效。</p> : <>
        <label className="form-field">姓名<input data-autofocus name="name" required maxLength={64} readOnly={busy} /></label>
        <label className="form-field">邮箱<input name="email" type="email" required maxLength={254} readOnly={busy} /></label>
      </>}
      {error && <p className="auth-message auth-error" role="alert">{error}</p>}
      <div className="admin-action-footer">
        <button className="quiet-button" type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary-button" type="submit" disabled={busy}>{user ? '生成重置码' : '创建账号'}</button>
      </div>
    </form>}
  </UserDialog>;
}

export default function AdminUsers({ users, policies, version, loading, busy, save, reload }: {
  users?: UsageUser[]; policies?: ManagementData; version: number; loading: boolean;
  busy: boolean; save: PolicySave; reload: () => void;
}) {
  const [search, setSearch] = useState('');
  const [email, setEmail] = useState('');
  const [action, setAction] = useState<UserAction | null>(null);
  const [resetError, setResetError] = useState(false);
  const query = search.trim().toLowerCase();
  const visible = users?.filter(user => !query || `${user.name} ${user.email} ${user.last_ip ?? ''}`.toLowerCase().includes(query)) ?? [];
  const selected = visible.find(user => user.email === email) ?? visible.find(user => user.role !== 'admin') ?? visible[0];
  const quotas = new Map(policies?.users.map(person => [person.id, person]));
  const person = selected && quotas.get(selected.id);
  const cloudModels = policies?.models.filter(({policy}) => policy.kind === 'cloud') ?? [];
  const closeAction = () => { setAction(null); setResetError(false); };

  return <>
    <div className="admin-user-columns">
      <section className="admin-panel" aria-labelledby="admin-users-list">
        <div className="admin-panel-head admin-toolbar"><h2 id="admin-users-list">账号列表</h2>
          <input className="admin-search" type="search" aria-label="搜索姓名、邮箱或 IP" placeholder="搜索姓名、邮箱或 IP" value={search} onChange={event => setSearch(event.target.value)} />
          <div className="admin-toolbar">
            <button className="quiet-button" type="button" disabled={busy || !policies?.users.length} onClick={() => setAction('reset-all')}>全量重置额度</button>
            <button className="primary-button" type="button" disabled={busy} onClick={() => setAction('create')}>添加用户</button>
          </div>
        </div>
        <div className="admin-table-scroll" role="region" tabIndex={0} aria-label="账号列表" aria-busy={loading}>
          <table className="admin-table admin-user-table"><caption className="sr-only">账号访问与额度</caption>
            <thead><tr><th scope="col">账号</th><th scope="col">最近访问</th><th scope="col" className="numeric">今日用量</th><th scope="col" className="numeric">日限额</th><th scope="col">操作</th></tr></thead>
            <tbody>{visible.map(user => {
              const quota = quotas.get(user.id)?.quota;
              return <tr key={user.id} data-selected={user.id === selected?.id || undefined}>
                <th scope="row">{nameOf(user)}{Boolean(user.hosted) && <small>南斗工作台</small>}<small>{user.email}</small></th>
                <td>{time(user.last_seen)}</td><td className="numeric">{formatCredits(quota?.usedToday)}</td>
                <td className="numeric">{quota?.daily === null ? '不限' : formatCredits(quota?.daily)}</td>
                <td><button className="admin-text-button" type="button" aria-label={`管理 ${user.email}`} aria-pressed={user.id === selected?.id} disabled={busy} onClick={() => setEmail(user.email)}>管理</button></td>
              </tr>;
            })}</tbody>
          </table>
          {users && !visible.length && <p className="admin-empty">{query ? '没有匹配的账号' : '暂无账号'}</p>}
        </div>
        <p className="admin-panel-note">用量及限额单位为积分。</p>
      </section>
      {selected && <aside className="admin-panel admin-inspector" aria-labelledby="admin-user-name">
        <h2 id="admin-user-name">{nameOf(selected)}</h2><p className="admin-muted">{selected.email}</p>
        <dl className="admin-account-stats">
          <dt>注册时间</dt><dd>{time(selected.created_at)}</dd><dt>最近访问</dt><dd>{time(selected.last_seen)}</dd><dt>来源 IP</dt><dd>{selected.last_ip ?? '—'}</dd>
          <dt>任务 / 图片</dt><dd>{metric(selected.tasks)} / {metric(selected.images)}</dd><dt>实际消耗</dt><dd>{formatCredits(selected.credits)} 积分</dd>
        </dl>
        {person && <div className="admin-limit-section">
          <h3>积分限额</h3>
          <LimitForm key={person.id + ':' + version} person={person} models={cloudModels} busy={busy || loading} save={payload => void save(payload, '额度已保存。')} />
          <p className="admin-muted">日限额每天北京时间 00:00 更新。</p>
        </div>}
        {(person || (selected.role !== 'admin' && !selected.hosted)) && <div className="admin-toolbar admin-inspector-actions">
          {selected.role !== 'admin' && !selected.hosted && <button className="quiet-button" type="button" disabled={busy} onClick={() => setAction({kind: 'password', user: selected})}>重置密码</button>}
          {person && <button className="quiet-button" type="button" disabled={busy} onClick={() => setAction({kind: 'quota', user: selected})}>重置额度</button>}
        </div>}
      </aside>}
    </div>
    {action === 'create' && <CredentialDialog close={closeAction} created={address => { setEmail(address); setSearch(''); reload(); }} />}
    {action && typeof action !== 'string' && action.kind === 'password' && <CredentialDialog user={action.user} close={closeAction} created={reload} />}
    {action && (action === 'reset-all' || (typeof action !== 'string' && action.kind === 'quota')) && <UserDialog title={action === 'reset-all' ? '全量重置额度' : '重置额度'} close={closeAction} busy={busy}>
      <p>确认重置{action === 'reset-all' ? `全部 ${policies?.users.length ?? 0} 个用户` : nameOf(action.user)}的积分用量？限额设置、历史账单和在途扣费保留。</p>
      {resetError && <p role="alert" className="auth-message auth-error">重置结果未确认，请核对用量。</p>}
      <div className="admin-action-footer">
        <button className="quiet-button" type="button" disabled={busy} data-autofocus onClick={closeAction}>取消</button>
        <button className="primary-button" type="button" disabled={busy} onClick={async () => {
          const result = await save(action === 'reset-all' ? {action: 'reset-all', confirm: true} : {action: 'reset-user', account: action.user.id}, '额度已重置。');
          if (result) closeAction(); else setResetError(true);
        }}>确认重置</button>
      </div>
    </UserDialog>}
  </>;
}

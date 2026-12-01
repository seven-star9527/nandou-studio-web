import { useEffect, useRef, useState } from 'react';
import { authRequest } from '../auth';
import { ThemeToggle } from '../theme';
import { policyEndpoint, useAdminQuery, videoEntries, type ManagementData, type UsageOverview, type VideoManagementData } from './admin-data';
import AdminUsage from './AdminUsage';
import AdminUsers from './AdminUsers';
import AdminVideoAccess, { type VideoAccessChange, type VideoAccessList } from './AdminVideoAccess';
import AdminProviderBalances, { type ProviderBalanceData } from './AdminProviderBalances';
import GlassTabs from './GlassTabs';
import Icon, { type IconName } from './Icon';
import ModelManagement from './ModelManagement';
import './admin-center.css';

const sections = {
  usage: { title: '用量查看', icon: 'layers' },
  balances: { title: '余额查询', icon: 'spark' },
  models: { title: '模型管理', icon: 'cube' },
  users: { title: '用户管理', icon: 'settings' },
  video: { title: '视频创作权限', icon: 'video' },
} satisfies Record<string, {title: string; icon: IconName}>;
type Section = keyof typeof sections;

export default function AdminCenter({ close, videoAccessChanged }: {
  close: () => void;
  videoAccessChanged: () => void;
}) {
  const [section, setSection] = useState<Section>('usage');
  const [modelKind, setModelKind] = useState<'image' | 'video'>('image');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const readsOverview = section === 'usage' || section === 'users';
  const readsPolicies = section === 'users' || (section === 'models' && modelKind === 'image');
  const readsVideoModels = section === 'models' && modelKind === 'video';
  const overview = useAdminQuery<UsageOverview>('admin/overview', readsOverview);
  const policies = useAdminQuery<ManagementData>(policyEndpoint, readsPolicies);
  const videoModels = useAdminQuery<VideoManagementData>('admin/video-models', readsVideoModels);
  const balances = useAdminQuery<ProviderBalanceData>('admin/provider-balances', section === 'balances');
  const videoAccess = useAdminQuery<VideoAccessList>('admin/video-access', section === 'video');
  const page = useRef<HTMLElement>(null);
  const content = useRef<HTMLElement>(null);
  const loading = section === 'video' ? videoAccess.loading : section === 'balances' ? balances.loading :
    readsOverview && overview.loading || readsPolicies && policies.loading || readsVideoModels && videoModels.loading;
  const errors = [readsOverview && overview.error, readsPolicies && policies.error, readsVideoModels && videoModels.error,
    section === 'balances' && balances.error, section === 'video' && videoAccess.error].filter(Boolean);
  useEffect(() => {
    page.current?.scrollTo(0, 0);
    content.current?.focus({preventScroll: true});
  }, [section]);

  const save = async (payload: object, success = '模型设置已保存。') => {
    if (busy) return false;
    setBusy(true); setMessage(undefined);
    try {
      await authRequest(policyEndpoint, payload);
      await policies.refresh();
      setMessage({text: success, error: false});
      return true;
    } catch (error) {
      setMessage({text: error instanceof Error ? error.message : '操作结果未确认，请刷新核对。', error: true});
      return false;
    } finally { setBusy(false); }
  };
  const saveVideo = async (changes: VideoAccessChange[]) => {
    setBusy(true); setMessage(undefined);
    try {
      const data = await authRequest<VideoAccessList>('admin/video-access', { changes });
      videoAccess.replace(data);
      videoAccessChanged();
      setMessage({text: '视频创作权限已保存。', error: false});
    } catch (cause) {
      setMessage({text: cause instanceof Error ? cause.message : '保存结果未确认，请刷新名单核对。', error: true});
    } finally { setBusy(false); }
  };
  const saveVideoModel = async (change: object) => {
    if (busy) return;
    setBusy(true); setMessage(undefined);
    try {
      videoModels.replace(await authRequest<VideoManagementData>('admin/video-models', change));
      videoAccessChanged();
      setMessage({text: '视频模型设置已保存。', error: false});
    } catch (cause) {
      setMessage({text: cause instanceof Error ? cause.message : '保存结果待确认，请刷新核对。', error: true});
    } finally { setBusy(false); }
  };
  const reload = () => {
    if (readsOverview) void overview.refresh();
    if (readsPolicies) void policies.refresh();
    if (readsVideoModels) void videoModels.refresh();
    if (section === 'balances') void balances.refresh();
    if (section === 'video') { setMessage(undefined); void videoAccess.refresh(); }
  };

  return <section ref={page} className="app-shell admin-center" aria-label="管理中心">
    <header className="admin-center-top">
      <div className="brand"><img className="brand-logo" src={`${import.meta.env.BASE_URL}brand/nandou-mark-on-dark.svg`} width={36} height={36} alt="" />Nandou Studio</div>
      <div className="admin-toolbar"><button type="button" className="quiet-button admin-back" disabled={busy} onClick={close}><Icon name="arrow" size={15} />返回创作</button><ThemeToggle /><span className="admin-role">管理员</span></div>
    </header>
    <div className="admin-center-layout">
      <aside className="admin-sidebar"><h2>管理中心</h2><nav aria-label="管理中心">
        {(Object.keys(sections) as Section[]).map(key => <button type="button" key={key} aria-current={section === key ? 'page' : undefined}
          disabled={busy} onClick={() => { if (key !== section) { setSection(key); setMessage(undefined); } }}><Icon name={sections[key].icon} size={17} />{sections[key].title}</button>)}
      </nav></aside>
      <main ref={content} tabIndex={-1} className="admin-center-main" aria-labelledby="admin-section-title">
        <header className="admin-section-heading"><h1 id="admin-section-title">{sections[section].title}</h1>
          <button type="button" className="quiet-button" disabled={loading || busy} onClick={reload}><Icon name="refresh" size={15} />刷新</button>
        </header>
        {section === 'models' && <GlassTabs className="usage-tabs segmented admin-model-kind" role="group" aria-label="模型类型">
          {(['image','video'] as const).map(kind => <button key={kind} type="button" className={modelKind === kind ? 'selected' : ''}
            aria-pressed={modelKind === kind} disabled={busy} onClick={() => { setModelKind(kind); setMessage(undefined); }}>{kind === 'image' ? '图片模型' : '视频模型'}</button>)}
        </GlassTabs>}
        {loading && <p className="admin-panel-note" role="status">正在读取…</p>}
        {errors.map((error, index) => <p key={index} className="auth-message auth-error" role="alert">{error}</p>)}
        {message && <p className={`auth-message ${message.error ? 'auth-error' : 'auth-success'}`} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
        {section === 'usage' && <AdminUsage data={overview.data} loading={overview.loading} refresh={reload} />}
        {section === 'balances' && <AdminProviderBalances data={balances.data} loading={balances.loading} />}
        {section === 'models' && modelKind === 'image' && policies.data && <ModelManagement key="image" models={policies.data.models} version={policies.version} save={payload => void save(payload)} busy={busy || policies.loading} />}
        {readsVideoModels && videoModels.data && <ModelManagement key="video" models={videoEntries(videoModels.data)} version={videoModels.version}
          save={payload => void saveVideoModel(payload)} busy={busy || videoModels.loading} />}
        {section === 'users' && <AdminUsers users={overview.data?.users} policies={policies.data} version={policies.version} loading={loading} busy={busy} save={save} reload={reload} />}
        {section === 'video' && videoAccess.data && <AdminVideoAccess data={videoAccess.data} version={videoAccess.version}
          busy={busy || loading || Boolean(videoAccess.error)} save={saveVideo} />}
      </main>
    </div>
  </section>;
}

import { formatCredits } from '../credit-contract';
import type { CloudAccount } from '../types';
import Icon from './Icon';

export default function CloudCreditsAccount({ account, loading, error, refresh }: { account: CloudAccount | null; loading: boolean; error: string; refresh: () => void }) {
  const quota = account?.studio_quota;
  const perModel = Object.entries(quota?.models ?? {}).filter(([,value])=>value.available !== null);
  const userDetail = quota ? [`已用 ${formatCredits(quota.used)} · 今日 ${formatCredits(quota.usedToday)} · 在途 ${formatCredits(quota.pending)} 积分`,
    ...perModel.map(([model,value])=>`${model}：剩余 ${formatCredits(value.available ?? 0)} 积分`)].join('\n') : error;
  const label = quota ? (quota.available === null ? perModel.length ? '可用积分：按模型' : '可用积分：不限' : `可用 ${formatCredits(quota.available)} 积分`) : '可用积分待查询';
  return <div className={`account-credits ${account?.state === 'partial' ? 'account-partial' : ''}`}>
    <span title={userDetail} role="status" aria-live="polite"><Icon name="spark" size={14} /><span>{loading && !account ? '积分读取中' : label}</span></span>
    <button className="icon-button" onClick={refresh} disabled={loading} aria-label="刷新可用积分" title="刷新可用积分"><Icon name="refresh" size={14} className={loading ? 'spinning' : ''} /></button>
  </div>;
}

import { formatCredits } from '../credit-contract';
import { time } from './admin-data';

interface ApimartAccount {
  label: string; account: number | null; available: number | null; token: number | null; unlimited: boolean;
  state: 'ready' | 'partial' | 'unavailable' | 'not_configured'; checked_at: string | null;
}
export interface ProviderBalanceData { apimart: ApimartAccount[]; minimax_region: 'cn' | 'global' }

const statuses = { ready: '查询成功', partial: '部分数据暂缺', unavailable: '查询暂不可用', not_configured: '渠道待配置' };
const credits = (value: number | null) => value === null ? '—' : `${formatCredits(value)} 积分`;

export default function AdminProviderBalances({ data, loading }: { data?: ProviderBalanceData; loading: boolean }) {
  const global = data?.minimax_region === 'global';
  const consoles = [
    { name:'OpenAI 官方', url:'https://platform.openai.com/settings/organization/billing/overview', label:'查看组织余额', description:'选择对应 API 组织，查看预付余额和剩余额度。' },
    { name:'MiniMax', url:global ? 'https://platform.minimax.io/user-center/payment/balance' : 'https://platform.minimax.cn/user-center/payment/balance', label:'查看按量余额', description:global ? '国际开放平台账户' : '国内开放平台账户' },
    { name:'Higgsfield', url:'https://open.higgsfield.ai/', label:'打开 API 控制台', description:'进入 API 工作区的账单页面查看账户余额。' },
  ];
  return <div className="admin-balance-grid">
    <section className="admin-panel admin-balance-card admin-balance-apimart" aria-labelledby="apimart-balance-heading" aria-busy={loading}>
      <h2 id="apimart-balance-heading">APIMart</h2>
      {!data && <p className="admin-muted">{loading ? '正在查询余额…' : '暂未读取余额'}</p>}
      {data && <div className="admin-balance-channels">{data.apimart.map(channel => <div className="admin-balance-channel" key={channel.label}>
        <div className="admin-balance-channel-head"><h3>{channel.label}</h3><small className={channel.state === 'ready' ? 'admin-positive' : 'admin-muted'}>{statuses[channel.state]}</small></div>
        <dl className="admin-account-stats"><dt>可用积分</dt><dd><strong>{credits(channel.available)}</strong></dd>
          <dt>账户余额</dt><dd>{credits(channel.account)}</dd><dt>密钥剩余额度</dt><dd>{channel.unlimited ? '不限额' : credits(channel.token)}</dd></dl>
        {channel.checked_at && <p className="admin-muted">查询时间 {time(channel.checked_at)}</p>}
      </div>)}</div>}
    </section>
    {consoles.map(({name,url,label,description}) => <section className="admin-panel admin-balance-card" key={name}>
      <h2>{name}</h2><p>{description}</p>
      <a className="quiet-button" href={url} target="_blank" rel="noopener noreferrer">{label}</a>
    </section>)}
  </div>;
}

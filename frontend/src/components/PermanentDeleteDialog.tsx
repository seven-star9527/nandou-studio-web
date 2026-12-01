import { useId, useRef, useState } from 'react';
import { authRequest } from '../auth';
import { useModalDialog } from '../useModalDialog';
import ModalPortal from './ModalPortal';
import '../history-refresh.css';

export const canPurgeStatus = (status: string) => ['completed', 'failed', 'cancelled', 'interrupted'].includes(status);

export default function PermanentDeleteDialog({ taskId, description, close, complete }: {
  taskId: string; description: string; close: () => void; complete: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const id = useId();
  const dismiss = () => { if (!pending.current) close(); };
  useModalDialog(true, dialog, dismiss);
  async function remove() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setProblem('');
    try {
      await authRequest('admin/tasks/purge', { task_id: taskId, confirm: taskId });
      complete(); close();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : '删除结果待确认，请核对任务明细。');
    } finally { pending.current = false; setBusy(false); }
  }
  return <ModalPortal><div className="modal-backdrop" onClick={dismiss}>
    <section ref={dialog} className="history-remove-dialog modal" tabIndex={-1} role="dialog" aria-modal="true"
      aria-labelledby={id + '-title'} aria-describedby={id + '-detail'} onClick={event => event.stopPropagation()}>
      <h2 id={id + '-title'}>永久删除此任务的作品？</h2>
      <p>{description}</p>
      <p id={id + '-detail'}>将删除生成文件和此任务保存的参考图副本，创作记录会移除，画布中的相关素材将不可用。此操作无法撤销，费用与审计记录保留。</p>
      {problem && <p className="history-error" role="alert">{problem}</p>}
      <div><button type="button" className="quiet-button" data-autofocus onClick={dismiss} disabled={busy}>取消</button>
        <button type="button" className="primary-button" onClick={() => void remove()} disabled={busy}>{busy ? '正在永久删除…' : '确认永久删除'}</button></div>
    </section>
  </div></ModalPortal>;
}

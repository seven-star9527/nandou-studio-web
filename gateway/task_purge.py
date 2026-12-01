"""Remove the files of one terminal Studio task while retaining its billing ledger."""
import hashlib
import re
import time
from pathlib import Path

from .store import TERMINAL
from .task_references import reference_directory


TASK_ID = re.compile(r'^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|legacy_[0-9a-f]{32})$')
OUTPUT_EXTENSIONS = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'}


class PurgeError(Exception):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


def add_file(paths, root, path):
    root, path = Path(root).resolve(), Path(path)
    if path.is_symlink() or not path.resolve().is_relative_to(root):
        raise PurgeError('发现不属于当前记录的文件位置，请联系运维核对。', 409)
    if path.is_file():
        paths.add(path.resolve())


def files_for_task(gateway, task):
    store = gateway.store
    key, owner = task['id'], task['owner_id']
    paths = set()
    account = store.one('SELECT swarm_id FROM users WHERE id=?', (owner,))
    if not account or not re.fullmatch(r'[a-zA-Z0-9_-]+', account['swarm_id']):
        raise PurgeError('无法核对作品归属。', 409)
    swarm = account['swarm_id']
    for row in store.all('SELECT url,owner_id FROM artifacts WHERE task_id=?', (key,)):
        url = row['url']
        if row['owner_id'] != owner or '\\' in url:
            raise PurgeError('无法核对作品归属。', 409)
        prefix = f'/View/{swarm}/'
        if url.startswith(prefix):
            root = gateway.output / swarm
            file = root / url[len(prefix):]
        elif url.startswith('/studio-results/') and url.count('/') == 2 and Path(url).name.startswith(key + '-'):
            root = gateway.results
            file = root / Path(url).name
        else:
            raise PurgeError('无法核对作品的原文件。', 409)
        if file.suffix.lower() not in OUTPUT_EXTENSIONS:
            raise PurgeError('无法核对作品格式。', 409)
        add_file(paths, root, file)
    if task['kind'] == 'cloud':
        job = store.one('SELECT rebuild_id FROM ai_retouch_jobs WHERE task_id=?', (key,))
        keys = [key]
        if job and job['rebuild_id'] and TASK_ID.fullmatch(job['rebuild_id']):
            keys.append(job['rebuild_id'])
        for item in keys:
            for file in gateway.results.glob(item + '-*'):
                if file.suffix.lower() in OUTPUT_EXTENSIONS:
                    add_file(paths, gateway.results, file)
    elif task['kind'] == 'quick':
        root = gateway.workbench.root / owner
        add_file(paths, root, root / (key + '.png'))
    elif task['kind'] == 'video':
        root = gateway.video.root / owner
        for name in ('clip.mp4', 'original.mp4', 'poster.webp', 'tail.webp'):
            add_file(paths, root, root / key / name)

    if task['kind'] in ('local', 'cloud'):
        folder = reference_directory(gateway.root, key)
        for file in folder.glob('*'):
            if file.name == 'manifest.json' or re.fullmatch(r'\d+\.(?:png|jpg|jpeg|webp)', file.name):
                add_file(paths, folder.parent, file)

    for file in paths:
        if store.one('SELECT 1 FROM artifacts WHERE disk_path=? AND task_id!=? LIMIT 1', (str(file), key)):
            raise PurgeError('原文件还关联另一条作品记录，已保留全部文件。', 409)
    return paths


def purge_task(gateway, key, actor, *, allow_unconfirmed=False):
    """Hide all access before unlinking, and resume a partially finished delete by task ID."""
    if not isinstance(key, str) or not TASK_ID.fullmatch(key):
        raise PurgeError('无效的任务编号。', 400)
    store = gateway.store
    task = store.task(key)
    if not task:
        raise PurgeError('创作记录不存在。', 404)
    if task['purge_finished_at']:
        return {'ok': True}
    if task['kind'] not in ('local', 'cloud', 'quick', 'video'):
        raise PurgeError('此类记录暂不支持永久删除。', 409)
    # Diagnostics can retire a test ledger entry with unknown upstream outcome;
    # the existing billing reconciler remains responsible for its settlement.
    unconfirmed = allow_unconfirmed and task['status'] == 'outcome_unknown'
    if (task['status'] not in TERMINAL and not unconfirmed) or key in gateway.retouch_workers:
        raise PurgeError('任务尚未结束，暂时无法永久删除。', 409)
    paths = files_for_task(gateway, task)
    with store.db:
        if store.db.execute('UPDATE tasks SET purged_at=? WHERE id=? AND purged_at IS NULL', (time.time(), key)).rowcount:
            store.db.execute('INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)',
                             (actor['id'], time.time(), actor['ip'], 'task_purge:' + key))
    try:
        for path in sorted(paths):
            stat = path.stat() if path.exists() else None
            if stat:
                for cache, sizes in ((gateway.root / 'runtime/image-previews', (144, 240)),
                                     (gateway.workbench.root / 'previews', (480, 560))):
                    for size in sizes:
                        digest = hashlib.sha256(f'{path}:{stat.st_mtime_ns}:{stat.st_size}:{size}'.encode()).hexdigest()
                        (cache / (digest + '.webp')).unlink(missing_ok=True)
            path.unlink(missing_ok=True)
    except OSError as exc:
        raise PurgeError('作品已隐藏，部分文件未能删除。请在任务明细重试。', 503) from exc
    with store.db:
        store.db.execute('UPDATE tasks SET purge_finished_at=? WHERE id=? AND purge_finished_at IS NULL', (time.time(), key))
    return {'ok': True}

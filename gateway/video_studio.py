"""Account-scoped video tasks and a local, non-billing media renderer."""
import asyncio
import hashlib
import io
import json
import logging
import math
import shutil
import tempfile
import time
import uuid
from pathlib import Path

from aiohttp import web
from PIL import Image, ImageOps

from .workbench import fail, private_history
from .video_providers import MINIMAX_RATE, ProviderError, ProviderRejected, VideoProviders, quote_for
from .video_model_policy import VideoModelPolicies, enforce_policy
from .model_management import ModelPolicyError


ROUTE = '/studio-agent/workbench/video/'
SAMPLE = '/studio/showcase/flare-clean-watercolor-box.webp'
RATIOS = {'16:9': (16, 9), '9:16': (9, 16), '1:1': (1, 1), '4:3': (4, 3), '3:4': (3, 4), '21:9': (21, 9)}
ROLES = {'text': (), 'first': ('first',), 'frames': ('first', 'last'), 'reference': ('reference',)}
MAX_SHOTS = 12
APIMART_MODELS = {'seedance': 'seedance-2.5', 'seedance-flash': 'seedance-2-5-flash'}
MODELS = {
    'seedance-flash': {
        'label': 'Seedance 2.5 Flash', 'provider': 'ark', 'sku': 'doubao-seedance-2-5-flash-261115',
        'max_seconds': 30, 'resolutions': ['480p', '720p'], 'default_resolution': '720p',
        'inputs': list(ROLES), 'draft': False,
    },
    'seedance': {
        'label': 'Seedance 2.5', 'provider': 'ark', 'sku': 'doubao-seedance-2-5-260628',
        'max_seconds': 30, 'resolutions': ['480p', '720p', '1080p', '4K'], 'default_resolution': '1080p',
        'inputs': list(ROLES), 'draft': True,
    },
    'h3': {
        'label': 'MiniMax H3', 'provider': 'minimax', 'sku': 'MiniMax-H3',
        'max_seconds': 15, 'resolutions': ['480p', '768p', '2K'], 'default_resolution': '768p',
        'inputs': list(ROLES), 'draft': False,
    },
    'magi': {
        'label': 'MAGI-2', 'provider': 'higgsfield', 'sku': 'sand/magi-2',
        'max_seconds': 30, 'resolutions': ['1080p'], 'default_resolution': '1080p',
        'inputs': list(ROLES), 'live_inputs': ['text', 'first', 'frames'], 'draft': False,
    },
}
log = logging.getLogger(__name__)


def uid(value):
    if not isinstance(value, str) or len(value) != 36:
        raise ValueError('Invalid identifier')
    return str(uuid.UUID(value))


def canvas(ratio, short_side=720):
    a, b = RATIOS[ratio]
    scale = min(short_side / min(a, b), 1280 / max(a, b))
    return 2 * round(a * scale / 2), 2 * round(b * scale / 2)


def bounded_number(value, lower, upper):
    if type(value) not in (float, int) or not math.isfinite(value) or not lower <= value <= upper:
        raise ValueError('Invalid trim')
    return round(value, 3)


async def ffmpeg(*args):
    process = await asyncio.create_subprocess_exec(
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        *map(str, args), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        await asyncio.wait_for(process.wait(), 120)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError('Video encoding failed')


async def inspect_video(source):
    process = await asyncio.create_subprocess_exec(
        'ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
        '-show_entries', 'format=duration:stream=codec_type,codec_name,pix_fmt,width,height', '-of', 'json', str(source),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        data, _ = await asyncio.wait_for(process.communicate(), 15)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise ProviderError('供应商交付的文件无法识别为 MP4。')
    info = json.loads(data)
    streams = info.get('streams', [])
    video = next((stream for stream in streams if stream.get('codec_type') == 'video'), {})
    width, height = video.get('width', 0), video.get('height', 0)
    duration = float(info.get('format', {}).get('duration', 0))
    if not (0 < width <= 8192 and 0 < height <= 8192 and .2 <= duration <= 60):
        raise ProviderError('供应商交付的视频尺寸或时长无效。')
    return {'width': width, 'height': height, 'duration': round(duration, 3),
            'codec': video.get('codec_name'), 'pixels': video.get('pix_fmt'),
            'audio': any(stream.get('codec_type') == 'audio' for stream in streams)}


def prepare_frame(source, target, width, height):
    with Image.open(source) as original:
        if original.width * original.height > 64_000_000:
            raise ValueError('Image too large')
        frame = ImageOps.fit(ImageOps.exif_transpose(original), (width, height)).convert('RGBA')
        background = Image.new('RGB', (width, height), '#eeece8')
        background.paste(frame, mask=frame.getchannel('A'))
        background.save(target)


def provider_image(source, ratio=None):
    """Make bounded JPEG derivatives; original owned references stay on disk."""
    with Image.open(source) as raw:
        if raw.width * raw.height > 64_000_000:
            raise ValueError('Image too large')
        bitmap = ImageOps.exif_transpose(raw)
        if ratio:
            bitmap = ImageOps.fit(bitmap, canvas(ratio))
        else:
            bitmap.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
            width, height = bitmap.size
            width, height = max(320, width, math.ceil(height * .4)), max(320, height, math.ceil(width * .4))
            rgba = bitmap.convert('RGBA')
            bitmap = Image.new('RGBA', (width, height), '#eeece8')
            bitmap.alpha_composite(rgba, ((width - rgba.width) // 2, (height - rgba.height) // 2))
        image = bitmap.convert('RGBA')
        output = Image.new('RGB', image.size, '#eeece8')
        output.paste(image, mask=image.getchannel('A'))
        result = io.BytesIO()
        output.save(result, format='JPEG', quality=92)
        return result.getvalue()


ENCODE = ('-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '22',
          '-pix_fmt', 'yuv420p', '-movflags', '+faststart')


class VideoStudio:
    def __init__(self, gateway, enabled, env_path, simulation=False, *, local_only=True):
        self.g = gateway
        self.store = gateway.store
        self.root = gateway.root / 'runtime/video-studio'
        self.enabled = enabled
        self.local_only = local_only
        self.simulation = simulation
        self.wake = asyncio.Event()
        self.worker = None
        self.live_worker = None
        self.live_wake = asyncio.Event()
        self.providers = VideoProviders(gateway, env_path)
        self.policies = VideoModelPolicies(self.store)

    def config(self, allow_live=False):
        live_tools = bool(shutil.which('ffmpeg') and shutil.which('ffprobe'))
        models = {key: self.model(key, allow_live) for key in MODELS}
        return {
            'enabled': self.enabled, 'ready': bool(self.enabled and shutil.which('ffmpeg')),
            'mode': 'local' if self.simulation else 'live', 'max_shots': MAX_SHOTS, 'ratios': list(RATIOS), 'sample': SAMPLE,
            'live_allowed': bool(self.enabled and allow_live), 'live_tools': live_tools,
            'models': [{'id': key, **model, 'live_available': bool(
                self.enabled and model['enabled'] and allow_live and live_tools and self.providers.key(model['provider'])
            )} for key, model in models.items()],
        }

    def model(self, key, live):
        supported = self.catalog_model(key, live)
        return self.policies.effective(key, supported) if supported else None

    def catalog_model(self, key, live):
        model = MODELS.get(key)
        if model is None:
            return None
        model = {**model, 'ratios': list(RATIOS), 'inputs': model.get('live_inputs', model['inputs']) if live else model['inputs']}
        model.pop('live_inputs', None)
        if live and key in APIMART_MODELS and self.providers.seedance_provider() == 'apimart':
            return {**model, 'provider': 'apimart', 'sku': APIMART_MODELS[key]}
        if live and key == 'h3':
            provider = self.providers.minimax_provider()
            return {**model, 'provider': provider, 'resolutions': list(MINIMAX_RATE[provider])}
        return model

    def admin_models(self):
        entries = []
        for key in MODELS:
            model = self.catalog_model(key, not self.simulation)
            entries.append({**self.policies.entry(key, model), 'label': model['label'], 'provider': model['provider'],
                            'configured': bool(self.providers.key(model['provider'])), 'sku': model['sku']})
        return {'models': entries}

    def save_model(self, change):
        if set(change) != {'id', 'revision', 'policy'} or not isinstance(change['id'], str) or change['id'] not in MODELS:
            raise ModelPolicyError('视频模型不存在。', 'video_model_invalid', 400)
        key = change['id']
        self.policies.save(key, self.catalog_model(key, not self.simulation), change['revision'], change['policy'])
        return self.admin_models()

    def start(self):
        if self.enabled:
            self.root.mkdir(parents=True, exist_ok=True)
            self.wake.set()
            self.worker = asyncio.create_task(self.run())
            with self.store.db:
                self.store.db.execute("UPDATE tasks SET status='outcome_unknown' WHERE kind='video' AND status='submitting'")
            self.live_wake.set()
            self.live_worker = asyncio.create_task(self.run_live())

    async def close(self):
        workers = [worker for worker in (self.worker, self.live_worker) if worker]
        for worker in workers:
            worker.cancel()
        await asyncio.gather(*workers, return_exceptions=True)

    def files(self, task):
        return self.root / task['owner_id'] / task['id']

    def task(self, user, key, *, own=True):
        item = self.store.task(uid(key))
        if not item or item['kind'] != 'video' or not self.store.task_visible(item, user):
            raise web.HTTPNotFound()
        if own and (item['owner_id'] != user['id'] or item['hidden_at']):
            raise web.HTTPNotFound()
        return item

    def asset(self, user, url):
        if not isinstance(url, str) or len(url) > 2048:
            raise web.HTTPNotFound()
        if url == SAMPLE:
            path = self.g.static / 'showcase/flare-clean-watercolor-box.webp'
            if not path.is_file():
                path = self.g.root / 'frontend/public/showcase/flare-clean-watercolor-box.webp'
            if path.is_file():
                return path
            raise web.HTTPNotFound()
        if url.startswith(ROUTE + 'media/'):
            parts = url[len(ROUTE + 'media/'):].split('/')
            if len(parts) != 2 or parts[1] != 'tail.webp':
                raise web.HTTPNotFound()
            item = self.task(user, parts[0])
            path = self.files(item) / 'tail.webp'
            if item['status'] == 'completed' and path.is_file():
                return path
            raise web.HTTPNotFound()
        return self.g.workbench.source({**user, 'role': 'user'}, url)

    def board_source(self, user, url):
        if not self.member_access(user):
            raise web.HTTPNotFound()
        parts = url[len(ROUTE + 'media/'):].split('/')
        if len(parts) != 2 or parts[1] != 'clip.mp4':
            raise web.HTTPNotFound()
        item = self.task(user, parts[0])
        path = self.files(item) / 'clip.mp4'
        if item['status'] != 'completed' or not path.is_file():
            raise web.HTTPNotFound()
        return path

    def prepare(self, user, data):
        model_id = data.get('model')
        model = self.model(model_id, data.get('mode') == 'live') if isinstance(model_id, str) else None
        input_mode = data.get('input')
        ratio, resolution = data.get('ratio'), data.get('resolution')
        if data.get('draft_source') is not None:
            return self.prepare_final(user, data)
        if not model:
            raise ValueError('Invalid generation settings')
        enforce_policy(model, data)
        duration, draft, audio = data.get('duration'), data.get('draft'), data.get('audio')
        prompt, refs = data.get('prompt'), data.get('refs')
        if (type(audio) is not bool
                or not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 6000
                or type(draft) is not bool or (draft and (not model['draft'] or resolution != '480p'))
                or not isinstance(refs, dict) or set(refs) != set(ROLES[input_mode])):
            raise ValueError('Invalid generation settings')
        for url in refs.values():
            self.asset(user, url)
        return {
            'action': 'generate', 'project': uid(data.get('project')), 'shot': uid(data.get('shot')),
            'original_prompt': prompt.strip(), 'input': input_mode, 'refs': refs,
            'model': model_id, 'sku': model['sku'], 'provider': model['provider'], 'ratio': ratio, 'resolution': resolution,
            'duration': duration, 'audio': audio, 'draft': draft,
        }

    def prepare_final(self, user, data):
        item = self.task(user, data['draft_source'])
        spec = json.loads(item['record_json'])
        provider = spec.get('provider', 'ark')
        max_age_days = 3 if provider == 'apimart' else 14
        if (item['status'] != 'completed' or spec['action'] != 'generate' or not spec['draft']
                or spec['project'] != uid(data.get('project')) or spec['shot'] != uid(data.get('shot'))
                or time.time() - item['started_at'] > max_age_days * 86400):
            raise web.HTTPNotFound()
        resolution = data.get('resolution')
        if data.get('model') != 'seedance' or resolution not in ('1080p', '4K'):
            raise ValueError('Invalid draft output')
        mode = data.get('mode', 'local')
        if mode != spec.get('mode', 'local'):
            raise ValueError('Draft and final must use the same provider')
        enforce_policy(self.model('seedance', mode == 'live'), {**spec, 'resolution': resolution})
        final = {key: spec[key] for key in (
            'action', 'project', 'shot', 'original_prompt', 'input', 'refs', 'model', 'sku', 'ratio', 'duration', 'audio',
        )}
        final.update(provider=provider, draft_source=item['id'], resolution=resolution, draft=False)
        if mode == 'live':
            final['provider_draft'] = spec['provider_task']
        return final

    def prepare_export(self, user, data):
        ratio, entries = data.get('ratio'), data.get('clips')
        if not isinstance(ratio, str) or ratio not in RATIOS or not isinstance(entries, list) or not 1 <= len(entries) <= MAX_SHOTS:
            raise ValueError('Invalid export settings')
        project = uid(data.get('project'))
        clips = []
        audio = False
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError('Invalid clip')
            item = self.task(user, entry.get('id'))
            spec = json.loads(item['record_json'])
            if (item['status'] != 'completed' or spec['action'] != 'generate'
                    or not (self.files(item) / 'clip.mp4').is_file()):
                raise web.HTTPNotFound()
            duration = (spec.get('media') or {}).get('duration', spec['duration'])
            audio = audio or bool((spec.get('media') or {}).get('audio'))
            start = bounded_number(entry.get('start'), 0, duration)
            end = bounded_number(entry.get('end'), 0, duration)
            if end - start < .249:
                raise ValueError('Clip shorter than minimum trim')
            clips.append({'id': item['id'], 'start': start, 'end': end})
        seconds = round(sum(clip['end'] - clip['start'] for clip in clips), 3)
        if seconds > 120:
            raise ValueError('Export exceeds 120 seconds')
        return {'action': 'export', 'project': project, 'ratio': ratio, 'clips': clips, 'duration': seconds, 'export_audio': audio}

    def public(self, item, *, summary=False):
        spec = json.loads(item['record_json'])
        response = {'id': item['id'], 'status': item['status'], 'created_at': item['started_at'], 'mode': spec.get('mode', 'local'),
                    'project': spec['project'], 'action': spec['action'], 'duration': spec['duration'], 'ratio': spec['ratio']}
        response.update({key: spec[key] for key in ('model', 'shot', 'draft', 'resolution', 'draft_source', 'provider_task', 'quote', 'usage_cost') if key in spec})
        if summary and isinstance(spec.get('original_prompt'), str):
            response['prompt_excerpt'] = ' '.join(spec['original_prompt'].split())[:100]
        if item['status'] == 'outcome_unknown':
            response['error'] = '付费提交结果待确认，请在供应商控制台核对原任务。'
        if spec.get('error'):
            response['error'] = spec['error']
        base = ROUTE + 'media/' + item['id'] + '/'
        if item['status'] == 'completed' and (self.files(item) / 'clip.mp4').is_file():
            size = canvas(spec['ratio'], 480 if spec.get('resolution') == '480p' else 720)
            response.update(url=base + 'clip.mp4', poster=base + 'poster.webp',
                            tail=base + 'tail.webp', width=size[0], height=size[1], audio=spec.get('export_audio', False))
            if media := spec.get('media'):
                response.update({key: media[key] for key in ('duration', 'width', 'height', 'audio')})
            if (self.files(item) / 'original.mp4').is_file():
                response['download_url'] = base + 'original.mp4'
        elif item['status'] == 'completed':
            response['error'] = '任务已结束，原视频文件暂不可读取。'
        return response

    def owned_jobs(self, owner_id, *, project=None, before=None, limit):
        params = [owner_id]
        filters = ''
        if project:
            filters += " AND json_extract(t.record_json,'$.project')=?"
            params.append(project)
        if before:
            filters += ' AND (t.started_at, t.id) < (?, ?)'
            params.extend((before['started_at'], before['id']))
        return self.store.all("""SELECT t.* FROM tasks t LEFT JOIN task_visibility v
            ON t.id=v.task_id AND t.owner_id=v.viewer_id
            WHERE t.owner_id=? AND t.kind='video' AND t.purged_at IS NULL AND v.hidden_at IS NULL""" + filters +
            ' ORDER BY t.started_at DESC, t.id DESC LIMIT ?', (*params, limit))

    def available_from(self, request):
        return self.enabled and (not self.local_only or not request['public_entry'])

    def member_access(self, user, request=None):
        if not self.enabled or (request is not None and not self.available_from(request)):
            return False
        row = self.store.one('SELECT video_access FROM users WHERE id=?', (user['id'],))
        return bool(row and row['video_access'])

    @staticmethod
    def access_denied():
        return web.json_response({'error': '当前账号未开通视频创作。请联系管理员。',
                                  'error_id': 'video_access_required'}, status=403)

    def paid_quote(self, spec):
        if not self.providers.key(spec['provider']):
            return None
        return quote_for(spec)

    async def submit(self, request, user, operation):
        data = await self.g.body(request)
        if not self.member_access(user, request):
            return self.access_denied()
        key = uid(data.get('id'))
        payload = {field: val for field, val in data.items() if field != 'id'}
        digest = hashlib.sha256(json.dumps([operation, payload], sort_keys=True).encode()).hexdigest()
        existing = self.store.task(key)
        if existing:
            existing = self.task(user, key)
            if existing['fingerprint'] != digest:
                return fail('同一个任务编号已有不同的提交内容。', 409)
            return web.json_response(self.public(existing))
        if not shutil.which('ffmpeg'):
            return fail('本机缺少 FFmpeg，暂时无法生成或导出视频。', 503)
        mode = data.get('mode', 'local')
        if mode not in ('local', 'live') or (operation == 'export' and mode != 'local'):
            return fail('请求的执行方式无效。', 400)
        if operation == 'generate' and mode == 'local' and not self.simulation:
            return fail('当前入口使用真实模型生成视频。', 403)
        if mode == 'live' and self.simulation:
            return fail('当前测试入口只使用本地模拟。', 403)
        spec = self.prepare(user, data) if operation == 'generate' else self.prepare_export(user, data)
        if mode == 'live':
            quote = self.paid_quote(spec)
            if not quote or not shutil.which('ffprobe'):
                return fail('请先配置当前渠道的 Key，并确认本机 FFprobe 可用。', 422)
            if data.get('confirm_paid') is not True or data.get('approved_quote') != quote:
                return fail('请重新查看报价并确认本次付费提交。', 409)
            if self.store.one("""SELECT 1 FROM tasks WHERE owner_id=? AND kind='video'
                AND status IN ('queued','submitting','processing','delivery_pending','outcome_unknown')
                AND json_extract(record_json,'$.mode')='live' AND json_extract(record_json,'$.shot')=?""",
                (user['id'], spec['shot'])):
                return fail('该镜头已有真实 API 任务正在处理或待确认，请先核对原任务。', 409)
            spec.update(mode='live', quote=quote)
        if self.store.one("SELECT count(*) n FROM tasks WHERE owner_id=? AND kind='video' AND status IN ('queued','submitting','processing','delivery_pending')", (user['id'],))['n'] >= 6:
            return fail('当前有 6 个视频任务在排队或处理中，请稍后再试。', 429)
        if self.store.one("SELECT count(*) n FROM tasks WHERE kind='video' AND status IN ('queued','submitting','processing','delivery_pending')")['n'] >= 24:
            return fail('本地视频队列已满，请稍后再试。', 429)
        with self.store.db:
            changed = self.store.db.execute("""INSERT OR IGNORE INTO tasks
                (id,owner_id,kind,model,status,requested,credits,started_at,fingerprint,record_json)
                VALUES (?,?,'video',?,'queued',1,0,?,?,?)""",
                (key, user['id'], spec.get('sku', '本地成片导出'), time.time(), digest, json.dumps(spec, ensure_ascii=False)))
        if not changed.rowcount:
            existing = self.task(user, key)
            if existing['fingerprint'] != digest:
                return fail('同一个任务编号已有不同的提交内容。', 409)
            return web.json_response(self.public(existing))
        (self.live_wake if mode == 'live' else self.wake).set()
        return web.json_response(self.public(self.store.task(key)), status=202)

    async def route(self, request, user, path):
        available = self.available_from(request)
        allowed = available and self.member_access(user)
        if path == 'config' and request.method == 'GET':
            return web.json_response({**(self.config(not self.simulation) if allowed else {'enabled': False, 'ready': False}),
                                      'available': available})
        if not available:
            raise web.HTTPNotFound()
        if not allowed:
            return self.access_denied()
        parts = path.split('/')
        if path == 'quote' and request.method == 'POST':
            if self.simulation:
                return fail('当前测试入口只使用本地模拟。', 403)
            data = await self.g.body(request)
            if not self.member_access(user, request):
                return self.access_denied()
            if data.get('mode') != 'live':
                return fail('请选择真实 API。', 400)
            quote = self.paid_quote(self.prepare(user, data))
            return web.json_response(quote) if quote else fail('请先配置该渠道的 API Key。', 422)
        if path == 'jobs' and request.method == 'GET':
            project = uid(request.query.get('project'))
            rows = self.owned_jobs(user['id'], project=project, limit=160)
            include = request.query.get('include', '')
            if len(include) > 2 * MAX_SHOTS * 37:
                raise ValueError('Too many attached clips')
            known = {row['id'] for row in rows}
            for key in filter(None, include.split(',')):
                try:
                    if key not in known:
                        rows.append(self.task(user, key))
                        known.add(key)
                except web.HTTPNotFound:
                    continue
            return private_history(request, user, [self.public(row) for row in rows])
        if path == 'history' and request.method == 'GET':
            project = uid(request.query['project']) if 'project' in request.query else None
            before = None
            if 'before' in request.query:
                before = self.store.task(uid(request.query['before']))
                if not before or before['owner_id'] != user['id'] or before['kind'] != 'video':
                    raise web.HTTPNotFound()
            page_size = 24
            rows = self.owned_jobs(user['id'], project=project, before=before, limit=page_size + 1)
            return private_history(request, user, {'items': [self.public(row, summary=True) for row in rows[:page_size]],
                'next': rows[page_size - 1]['id'] if len(rows) > page_size else None})
        if len(parts) == 2 and parts[0] == 'jobs' and request.method == 'GET':
            return web.json_response(self.public(self.task(user, parts[1], own=False)))
        if path in ('generate', 'export') and request.method == 'POST':
            return await self.submit(request, user, path)
        if len(parts) == 3 and parts[0] == 'media' and request.method in ('GET', 'HEAD'):
            item = self.task(user, parts[1], own=False)
            if item['status'] != 'completed' or parts[2] not in ('clip.mp4', 'original.mp4', 'poster.webp', 'tail.webp'):
                raise web.HTTPNotFound()
            target = self.files(item) / parts[2]
            if not target.is_file():
                raise web.HTTPNotFound()
            return web.FileResponse(target, headers={'Content-Type': 'video/mp4' if target.suffix == '.mp4' else 'image/webp',
                                                    'Cache-Control': 'private, no-store'})
        raise web.HTTPNotFound()

    async def run(self):
        while True:
            await self.wake.wait()
            self.wake.clear()
            while item := self.store.one("""SELECT * FROM tasks WHERE kind='video' AND status IN ('queued','processing')
                    AND COALESCE(json_extract(record_json,'$.mode'),'local')='local' ORDER BY started_at LIMIT 1"""):
                await self.render(item)

    async def run_live(self):
        while True:
            item = self.store.one("""SELECT * FROM tasks WHERE kind='video'
                AND status IN ('queued','processing','delivery_pending') AND json_extract(record_json,'$.mode')='live'
                AND COALESCE(json_extract(record_json,'$.poll_after'),0)<=?
                ORDER BY CASE status WHEN 'queued' THEN 1 ELSE 0 END, started_at LIMIT 1""", (time.time(),))
            if item:
                await self.live_step(item)
                continue
            self.live_wake.clear()
            try:
                await asyncio.wait_for(self.live_wake.wait(), 4)
            except TimeoutError:
                pass

    def save_live(self, item, spec, status, error=None, delay=0):
        spec.pop('error', None)
        if error:
            spec['error'] = error
        spec['poll_after'] = time.time() + delay
        changes = {'status': status, 'record_json': json.dumps(spec, ensure_ascii=False)}
        if status in ('failed', 'completed'):
            end = time.time()
            changes.update(completed=int(status == 'completed'), ended_at=end, seconds=end - item['started_at'])
        self.store.update_task(item['id'], **changes)

    async def live_step(self, item):
        spec = json.loads(item['record_json'])
        if item['status'] == 'queued':
            await self.create_live(item, spec)
            return
        phase = item['status']
        try:
            state, url, usage_cost = await self.providers.poll(spec)
            state = str(state or '').lower()
            if state in ('failed', 'fail', 'cancelled', 'canceled', 'expired', 'nsfw', 'error'):
                self.save_live(item, spec, 'failed', '供应商任务已结束且未交付视频，请在供应商控制台核对。')
                return
            if state not in ('success', 'succeeded', 'completed'):
                self.save_live(item, spec, phase, delay=10)
                return
            phase = 'delivery_pending'
            if usage_cost is not None:
                spec['usage_cost'] = usage_cost
            self.save_live(item, spec, phase, delay=12)
            if not url:
                raise ProviderError('供应商已完成，视频链接待返回。')
            spec['media'] = await self.save_live_media(item, url)
            self.save_live(item, spec, 'completed')
        except Exception as error:
            delay = min(120, max(15, int(spec.get('retry_delay', 8)) * 2))
            spec['retry_delay'] = delay
            hint = str(error) if isinstance(error, ProviderError) else (
                '视频转存暂未完成，正在按原任务重试。' if phase == 'delivery_pending' else '暂时无法查询，正在按原任务重试。'
            )
            self.save_live(item, spec, phase, hint, delay)

    async def create_live(self, item, spec):
        submitted = False
        try:
            user = self.store.one('SELECT * FROM users WHERE id=?', (item['owner_id'],))
            if not user or not user['video_access']:
                self.save_live(item, spec, 'failed', '视频创作权限已收回，排队任务已停止。')
                return
            images = {}
            if not spec.get('provider_draft'):
                for role, url in spec['refs'].items():
                    crop = spec['ratio'] if role in ('first', 'last') else None
                    images[role] = await asyncio.to_thread(provider_image, self.asset(user, url), crop)
            if self.store.task(item['id'])['status'] != 'queued':
                return
            # APIMart can bill an upload when the account's free allowance is exhausted.
            if spec['provider'] == 'apimart' and images:
                self.save_live(item, spec, 'submitting')
                submitted = True
            path, data = await self.providers.prepare(spec, images)
            current = self.store.one('SELECT video_access, video_access_revision FROM users WHERE id=?', (user['id'],))
            if not current['video_access'] or current['video_access_revision'] != user['video_access_revision']:
                if submitted:
                    self.save_live(item, spec, 'failed', '视频创作权限已收回，任务未提交。')
                return
            if not submitted:
                self.save_live(item, spec, 'submitting')
                submitted = True
            spec['provider_task'] = await self.providers.create(spec['provider'], path, data)
            self.save_live(item, spec, 'processing', delay=8)
        except ProviderRejected as error:
            self.save_live(item, spec, 'failed', str(error))
        except Exception as error:
            if submitted:
                self.save_live(item, spec, 'outcome_unknown')
            else:
                hint = str(error) if isinstance(error, ProviderError) else '素材准备失败，请核对图片与渠道配置。'
                self.save_live(item, spec, 'failed', hint)

    async def save_live_media(self, item, url):
        target = self.files(item)
        target.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=target, ignore_cleanup_errors=True) as directory:
            temp = Path(directory)
            original = temp / 'original.mp4'
            clip = temp / 'clip.mp4'
            await self.providers.download(url, original)
            info = await inspect_video(original)
            source = ('-protocol_whitelist', 'file', '-f', 'mov', '-i', original)
            if info['codec'] == 'h264' and info['pixels'] in ('yuv420p', 'yuvj420p'):
                original.replace(clip)
            else:
                normalize = "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
                await ffmpeg('-filter_threads', 1, *source, '-map', '0:v:0', '-map', '0:a:0?',
                             '-vf', normalize, *ENCODE[1:], '-c:a', 'aac', clip)
            clip_input = ('-protocol_whitelist', 'file', '-f', 'mov', '-i', clip)
            await ffmpeg(*clip_input, '-frames:v', 1, '-vf', 'scale=480:-2', temp / 'poster.webp')
            await ffmpeg('-ss', max(0, info['duration'] - .13), *clip_input, '-frames:v', 1, temp / 'tail.webp')
            for path in (temp / 'poster.webp', temp / 'tail.webp', original, clip):
                if path.is_file():
                    path.replace(target / path.name)
        return info

    async def render(self, item):
        key = item['id']
        spec = json.loads(item['record_json'])
        self.store.update_task(key, status='processing')
        try:
            user = self.store.one('SELECT * FROM users WHERE id=?', (item['owner_id'],))
            target = self.files(item)
            target.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target, ignore_cleanup_errors=True) as directory:
                temp = Path(directory)
                output = temp / 'clip.mp4'
                if spec['action'] == 'generate':
                    await self.generate_local(user, spec, temp, output)
                else:
                    await self.export_local(user, spec, temp, output)
                await ffmpeg('-i', output, '-frames:v', 1, '-vf', 'scale=480:-2', temp / 'poster.webp')
                await ffmpeg('-ss', max(0, spec['duration'] - .13), '-i', output, '-frames:v', 1, temp / 'tail.webp')
                for name in ('poster.webp', 'tail.webp', 'clip.mp4'):
                    (temp / name).replace(target / name)
            end = time.time()
            self.store.update_task(key, status='completed', completed=1, ended_at=end, seconds=end - item['started_at'], credits=0)
        except Exception as exc:
            log.warning('Local video task %s failed (%s)', key, type(exc).__name__)
            spec['error'] = ('参考素材已不可用，请重新选择。' if isinstance(exc, web.HTTPNotFound)
                             else '本地视频处理失败，请检查素材与 FFmpeg 后重试。')
            self.store.update_task(key, status='failed', ended_at=time.time(), credits=0,
                                   record_json=json.dumps(spec, ensure_ascii=False))

    async def generate_local(self, user, spec, temp, output):
        width, height = canvas(spec['ratio'], 480 if spec['resolution'] == '480p' else 720)
        if spec.get('draft_source'):
            draft = self.task(user, spec['draft_source'])
            await ffmpeg('-i', self.files(draft) / 'clip.mp4', '-vf', f'scale={width}:{height}', *ENCODE, output)
            return
        frames = spec['duration'] * 24
        refs = spec['refs']
        source = self.asset(user, refs.get('first') or refs.get('reference') or SAMPLE)
        first = temp / 'first.png'
        await asyncio.to_thread(prepare_frame, source, first, width, height)
        if last := refs.get('last'):
            end = temp / 'last.png'
            await asyncio.to_thread(prepare_frame, self.asset(user, last), end, width, height)
            offset = spec['duration'] * .5
            await ffmpeg('-filter_complex_threads', 1, '-loop', 1, '-framerate', 24, '-i', first,
                         '-loop', 1, '-framerate', 24, '-i', end, '-filter_complex',
                         f'[0:v][1:v]xfade=transition=fade:duration={offset - .1}:offset={offset}',
                         '-t', spec['duration'], *ENCODE, output)
        else:
            # Upscaling before zoompan avoids whole-pixel jumps in the slow push.
            move = (f'scale={width * 2}:{height * 2},zoompan=z=1+0.075*on/{frames - 1}'
                    f':x=iw/2-iw/zoom/2:y=ih/2-ih/zoom/2:d={frames}:s={width}x{height}:fps=24')
            await ffmpeg('-filter_threads', 1, '-i', first, '-vf', move, '-frames:v', frames, *ENCODE, output)

    async def export_local(self, user, spec, temp, output):
        width, height = canvas(spec['ratio'])
        normalize = (f'scale={width}:{height}:force_original_aspect_ratio=decrease,'
                     f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24')
        lines = []
        for index, clip in enumerate(spec['clips']):
            item = self.task(user, clip['id'])
            name = f'segment-{index:02d}.mp4'
            folder = self.files(item)
            source = folder / 'original.mp4' if (folder / 'original.mp4').is_file() else folder / 'clip.mp4'
            inputs = ['-ss', clip['start'], '-protocol_whitelist', 'file', '-f', 'mov', '-i', source]
            encoders = ENCODE
            if spec.get('export_audio'):
                has_audio = (json.loads(item['record_json']).get('media') or {}).get('audio')
                if not has_audio:
                    inputs.extend(('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'))
                encoders = (*ENCODE[1:], '-map', '0:v:0', '-map', '0:a:0' if has_audio else '1:a:0',
                            '-af', 'aresample=48000,apad', '-ac', '2', '-c:a', 'aac')
            await ffmpeg('-filter_threads', 1, *inputs, '-t', round(clip['end'] - clip['start'], 3),
                         '-vf', normalize, *encoders, temp / name)
            lines.append(f"file '{name}'\n")
        manifest = temp / 'clips.txt'
        manifest.write_text(''.join(lines), encoding='utf-8')
        await ffmpeg('-f', 'concat', '-safe', 1, '-i', manifest, '-c', 'copy', '-movflags', '+faststart', output)

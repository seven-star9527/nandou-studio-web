"""Private media, quick jobs and source resolution for the comparison board."""
import asyncio
import hashlib
import json
import logging
import math
import time
from datetime import datetime, timezone
import uuid
from pathlib import Path
from urllib.parse import unquote

from aiohttp import web
from PIL import Image
from .image_uploads import original_image_bytes, ImageUploadError
from .image_preview import preview_path, svg_headers
from .task_references import reference_directory, task_references
from .compare_board import CompareBoard
from .board_video import upload_video, video_source
from .quick_edits import RECIPES, backdrop_option, checked_points, checked_subject_marks, correct_mask, cutout, heal_product_spots, product_retouch, replace_backdrop, retouch_or_enlarge, retouch_settings, upscale_size
from .photocraft import PhotoCraftError, load_config
from .agent_limits import AgentError

MEDIA = '/studio-agent/workbench/media/'


def private_history(request, user, payload):
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    etag = '"' + hashlib.sha256(user["id"].encode() + body).hexdigest() + '"'
    headers = {"ETag": etag, "Cache-Control": "private, no-cache", "Vary": "Cookie"}
    if request.headers.get("If-None-Match") == etag:
        return web.Response(status=304, headers=headers)
    return web.Response(body=body, content_type="application/json", headers=headers)


def identifier(value):
    return uuid.UUID(str(value)).hex


def fail(message, status):
    return web.json_response({'error': message}, status=status)


def dimensions(path):
    with Image.open(path) as image:
        rotated = image.getexif().get(274) in (5, 6, 7, 8)
        return (image.height, image.width) if rotated else image.size


class Workbench:
    def __init__(self, gateway):
        self.g = gateway
        self.store = gateway.store
        self.root = gateway.root / 'runtime/workbench'
        self.root.mkdir(parents=True, exist_ok=True)
        self.cutout_model = gateway.root / 'models/birefnet-general-lite.onnx'
        self.slots = asyncio.Semaphore(2)
        self.running = set()
        self.board = CompareBoard(self)
        self.store.db.executescript("""
          CREATE TABLE IF NOT EXISTS studio_media(
            id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,name TEXT NOT NULL,extension TEXT NOT NULL,
            width INTEGER NOT NULL,height INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS studio_quick_jobs(
            id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,source TEXT NOT NULL,tool TEXT NOT NULL,
            option TEXT NOT NULL,status TEXT NOT NULL,error TEXT,created_at INTEGER NOT NULL);
          UPDATE studio_quick_jobs SET status='failed',error='服务已重启，请核对原图后重新处理。'
            WHERE status='processing';
        """)
        if not any(row[1] == 'mask_json' for row in self.store.db.execute('PRAGMA table_info(studio_quick_jobs)')):
            self.store.db.execute("ALTER TABLE studio_quick_jobs ADD COLUMN mask_json TEXT")
            self.store.db.commit()
        if not any(row[1] == 'subject' for row in self.store.db.execute('PRAGMA table_info(studio_quick_jobs)')):
            self.store.db.execute("ALTER TABLE studio_quick_jobs ADD COLUMN subject TEXT")
            self.store.db.commit()

    def media(self, uid, mid):
        row = self.store.one("""SELECT m.* FROM studio_media m LEFT JOIN task_visibility v
          ON v.task_id=m.id AND v.viewer_id=m.owner_id LEFT JOIN tasks t ON t.id=m.id AND t.owner_id=m.owner_id
          WHERE m.id=? AND m.owner_id=? AND v.hidden_at IS NULL AND t.purged_at IS NULL""", (mid, uid))
        if not row:
            raise web.HTTPNotFound()
        return row

    def info(self, uid, mid):
        row = self.media(uid, mid)
        return {'url': MEDIA + mid, 'name': row['name'], 'width': row['width'], 'height': row['height']}

    def source(self, user, url, *, board=False):
        if not isinstance(url, str) or len(url) > 2048 or '?' in url or '#' in url:
            raise web.HTTPNotFound()
        if url.startswith(MEDIA):
            mid = identifier(url[len(MEDIA):])
            uid = user['id']
            if user['role'] == 'admin':
                # Only published quick-edit results are part of the all-accounts history.
                task = self.store.task(mid)
                if task and task['kind'] == 'quick':
                    uid = task['owner_id']
            row = self.media(uid, mid)
            path = self.root / uid / (row['id'] + row['extension'])
        elif url.startswith('/studio-references/'):
            parts = url.split('/')
            if len(parts) != 4:
                raise web.HTTPNotFound()
            task = self.store.task(parts[2])
            if (not self.store.task_visible(task, user) or task['hidden_at']
                    or (task['kind'] == 'video' and not self.g.video.member_access(user))):
                raise web.HTTPNotFound()
            if not any(entry['url'] == url for entry in task_references(self.g.root, parts[2])):
                raise web.HTTPNotFound()
            path = reference_directory(self.g.root, parts[2]) / parts[3]
        elif url.startswith('/studio-agent/assets/'):
            aid = identifier(url.split('/')[-1])
            asset = self.store.one('SELECT a.chat_id FROM agent_assets a JOIN agent_chats c ON c.id=a.chat_id WHERE a.id=? AND c.owner_id=? AND c.hidden_at IS NULL', (aid, user['id']))
            if not asset:
                raise web.HTTPNotFound()
            try:
                row = self.g.agent.resolve_asset(asset['chat_id'], {**user, 'role':'user'}, aid)
            except ValueError:
                raise web.HTTPNotFound()
            path = Path(row['path'])
        else:
            raw = unquote(url)
            if raw.startswith('/Output/'):
                raw = '/View/' + user['swarm_id'] + '/' + raw[len('/Output/'):]
            if not raw.startswith(('/View/', '/studio-results/')):
                raise web.HTTPNotFound()
            row = self.store.visible_artifact(raw, user)
            if not row or row['hidden_at']:
                raise web.HTTPNotFound()
            path = Path(row['disk_path']).resolve()
            if not any(path.is_relative_to(root.resolve()) for root in (self.g.output, self.g.results)):
                raise web.HTTPNotFound()
        allowed = ('.png','.jpg','.jpeg','.webp','.gif')
        if board and url.startswith('/studio-results/'):
            allowed += ('.svg',)
        if not path.is_file() or path.suffix.lower() not in allowed:
            raise web.HTTPNotFound()
        return path

    async def upload(self, user, data):
        uid, mid = user['id'], uuid.uuid4().hex
        name = str(data.get('name') or '上传图片')[:160]
        binary, ext = await asyncio.to_thread(original_image_bytes, data.get('data_url'))
        folder = self.root / uid
        folder.mkdir(exist_ok=True)
        path = folder / (mid + ext)
        await asyncio.to_thread(path.write_bytes, binary)
        try:
            width, height = await asyncio.to_thread(dimensions, path)
            with self.store.db:
                self.store.db.execute('INSERT INTO studio_media VALUES(?,?,?,?,?,?)', (mid, uid, name, ext, width, height))
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return web.json_response(self.info(uid, mid))

    def job(self, user, jid):
        row = self.store.one('SELECT * FROM studio_quick_jobs WHERE id=? AND owner_id=?', (jid,user['id']))
        if not row:
            raise web.HTTPNotFound()
        result = self.info(user['id'], jid) if row['status']=='completed' else None
        instructions=json.loads(row['mask_json']) if row['mask_json'] else {}
        return {'id':jid, 'status':row['status'], 'error':row['error'], 'result':result,
                'include':instructions.get('include',[]),'marks':instructions.get('marks',[]),
                'source':row['source'], 'tool':row['tool'], 'option':row['option'], 'subject':row['subject']}

    async def submit(self, user, data):
        jid = identifier(data.get('id'))
        tool, option, source = data.get('tool'), data.get('option'), data.get('source')
        if tool=='retouch':
            retouch_settings(option)
        elif tool=='cutout' and backdrop_option(option):
            if not isinstance(source,str) or not source.startswith(MEDIA) or data.get('mask') is not None:
                raise ValueError('请选择已经完成的透明底结果。')
            parent = self.job(user,identifier(source[len(MEDIA):]))
            if parent['tool']!='cutout' or parent['option'] not in RECIPES['cutout'] or not parent['result']:
                raise ValueError('请选择已经完成的透明底结果。')
        elif not isinstance(tool, str) or tool not in RECIPES or option not in RECIPES[tool]:
            raise ValueError('unknown recipe')
        mask = data.get('mask')
        encoded = None
        base = None
        marks=data.get('marks')
        if marks is not None and (tool,option)!=('cutout','subjects'):
            raise ValueError('unexpected subject marks')
        if option=='subjects':
            checked_subject_marks(marks)
            encoded=json.dumps({'marks':marks},sort_keys=True,separators=(',',':'))
        points=data.get('include')
        if points is not None and (tool!='cutout' or option not in ('include','pick')):
            raise ValueError('unexpected subject points')
        if tool=='cutout' and option in ('include','pick'):
            checked_points(points)
            encoded=json.dumps({'include':points},sort_keys=True,separators=(',',':'))
        if mask is not None:
            if tool not in ('cutout','retouch') or not isinstance(mask,dict) or set(mask)!={'base','strokes'}:
                raise ValueError('invalid mask')
            parent = self.job(user,identifier(mask.get('base')))
            if (marks or [])!=parent['marks'] or (points or [])!=parent['include'] or parent['tool']!=tool or source!=parent['source'] or option!=parent['option'] or not parent['result']:
                raise ValueError('invalid mask source')
            base = self.source(user,parent['result']['url'])
            strokes = mask.get('strokes')
            if not isinstance(strokes,list) or not 1<=len(strokes)<=200:
                raise ValueError('invalid strokes')
            points_count = 0
            for stroke in strokes:
                if not isinstance(stroke,dict) or stroke.get('mode') not in (('heal',) if tool=='retouch' else ('keep','erase')):
                    raise ValueError('invalid stroke')
                radius, path_points = stroke.get('radius'), stroke.get('points')
                if type(radius) not in (float,int) or not .001<=radius<=.15 or not isinstance(path_points,list) or not path_points:
                    raise ValueError('invalid brush')
                points_count += len(path_points)
                if points_count>24000 or any(not isinstance(p,list) or len(p)!=2 or any(type(v) not in (float,int) or not math.isfinite(v) or not 0<=v<=1 for v in p) for p in path_points):
                    raise ValueError('invalid points')
            encoded = json.dumps({**mask, **({'include':points} if points else {}), **({'marks':marks} if marks else {})},sort_keys=True,separators=(',',':'))
        existing = self.store.one('SELECT owner_id,mask_json FROM studio_quick_jobs WHERE id=?', (jid,))
        if existing:
            previous = self.job(user, jid)
            if existing['mask_json'] != encoded or (source,tool,option) != (previous['source'],previous['tool'],previous['option']):
                return fail('该请求编号已经用于另一张图片。',409)
            return web.json_response(previous)
        path = self.source(user, source)
        if path.suffix.lower() == '.gif':
            return fail('快捷修图处理静态图。请先选取 GIF 中需要编辑的一帧。',400)
        if tool == 'upscale':
            width, height = dimensions(path)
            try:
                upscale_size(width,height,option)
            except ValueError as exc:
                return fail(str(exc),400)
        if self.store.one("SELECT 1 FROM studio_quick_jobs WHERE owner_id=? AND status='processing'",(user['id'],)):
            return fail('上一张图片仍在处理中。',409)
        with self.store.db:
            self.store.db.execute("INSERT INTO studio_quick_jobs(id,owner_id,source,tool,option,status,error,created_at,mask_json) VALUES(?,?,?,?,?,'processing',NULL,unixepoch(),?)",
                                  (jid,user['id'],source,tool,option,encoded))
        task = asyncio.create_task(self.process(user['id'],jid,path,tool,option,base,mask,points,marks))
        self.running.add(task)
        task.add_done_callback(self.running.discard)
        return web.json_response(self.job(user,jid),status=202)

    async def process(self, uid, jid, source, tool, option, base, mask, points=None, marks=None):
        folder = self.root / uid
        folder.mkdir(exist_ok=True)
        temp, final = folder / (jid + '.part'), folder / (jid + '.png')
        subject = None
        try:
            async with self.slots:
                if base is not None and tool=='retouch':
                    subject=self.store.one('SELECT subject FROM studio_quick_jobs WHERE id=? AND owner_id=?',(identifier(mask['base']),uid))['subject']
                    await heal_product_spots(load_config(self.g.root)['executable'],base,temp,mask['strokes'])
                elif base is not None:
                    await asyncio.to_thread(correct_mask,source,base,temp,mask['strokes'])
                elif tool=='cutout' and backdrop_option(option):
                    await replace_backdrop(load_config(self.g.root)['executable'],source,temp,option)
                elif tool == 'cutout':
                    await cutout(self.cutout_model,source,temp,points,option=='pick',option=='hands',marks)
                elif tool == 'retouch':
                    subject = await product_retouch(self.cutout_model,source,temp,option)
                else:
                    await asyncio.to_thread(retouch_or_enlarge,source,temp,tool,option,
                                            model_dir=self.g.root/'models/upscale_models')
                w,h = dimensions(temp)
                temp.replace(final)
            name = {'cutout':'透明底','retouch':'主图精修','upscale':'高清放大'}[tool] + '.png'
            if tool=='cutout' and backdrop_option(option):
                name = '影棚背景.png' if option.startswith('studio:') else '纯色背景.png'
            with self.store.db:
                self.store.db.execute('INSERT INTO studio_media VALUES(?,?,?,?,?,?)',(jid,uid,name,'.png',w,h))
                self.store.db.execute("""INSERT INTO tasks(id,owner_id,kind,model,status,requested,completed,started_at,ended_at,credits)
                  SELECT id,owner_id,'quick',tool,'completed',1,1,created_at,?,0 FROM studio_quick_jobs WHERE id=?""",(time.time(),jid))
                self.store.db.execute("UPDATE studio_quick_jobs SET status='completed',subject=? WHERE id=?",(subject,jid))
        except Exception as exc:
            if isinstance(exc,(ValueError,PhotoCraftError,AgentError)):
                message = str(exc)
            else:
                logging.getLogger(__name__).warning('quick edit failed: %s',type(exc).__name__)
                message = '本机处理未完成，请核对原图和修图服务。'
            with self.store.db:
                self.store.db.execute("UPDATE studio_quick_jobs SET status='failed',error=? WHERE id=?",(message,jid))
        finally:
            temp.unlink(missing_ok=True)

    async def route(self, request, user, route):
        if route=='ai-retouch' and request.method=='POST':
            data=await self.g.body(request)
            try:
                path=self.source(user,data.get('source'))
            except web.HTTPNotFound:
                return fail('上次使用的原图已不可用，请点击「更换图片」重新上传。',404)
            from .ai_retouch import MATERIALS, source_ratio
            category=data.get('category','auto')
            note=data.get('instruction','')
            if category not in ('auto',*MATERIALS) or not isinstance(note,str) or len(note)>2000:
                raise ValueError('invalid retouch options')
            cloud={'model':'gpt-image-2.6-sunburst','size':source_ratio(dimensions(path)),
                   'resolution':'4K','quality':'high','output_format':'png','n':1}
            if data.get('quote_only'):
                quote = await self.g.cloud_quote(user,{**cloud,'operation':'edit','retouch_category':category,'prompt':note})
                return web.json_response(quote, status=403 if quote.get('error_id') in ('model_disabled', 'model_parameters_restricted') else 503 if quote.get('error') else 200)
            original=await asyncio.to_thread(self.g.agent.inline,{'path':path})
            return await self.g.submit_cloud(user,{**cloud,'operation':'edit','prompt':'帮我把这张图精修一下。'+note,
                'retouch_category':category,'reference_images':[original],'request_id':data.get('id')})
        if route.startswith('ai-retouch/') and request.method=='GET':
            parts = route.split('/')
            if len(parts) not in (2, 3):
                raise web.HTTPNotFound()
            tid = str(uuid.UUID(parts[1]))
            task=self.store.task(tid)
            if not self.store.task_visible(task,user) or task['owner_id']!=user['id']:
                raise web.HTTPNotFound()
            if len(parts) == 3:
                job = self.store.one('SELECT engine_url,rebuild_url,output_json FROM ai_retouch_jobs WHERE task_id=?', (tid,))
                if not job or not job['output_json'] or not job['engine_url']:
                    raise web.HTTPNotFound()
                raw = self.g.results / Path(job['rebuild_url'] or job['engine_url']).name
                url = '/studio-agent/workbench/' + route
                if json.loads(job['output_json']).get('model_original') != url or not raw.is_file():
                    raise web.HTTPNotFound()
                return web.FileResponse(raw)
            return web.json_response(self.store.public_task(json.loads(task['record_json']),task))
        if route == 'history' and request.method == 'GET':
            rows = self.store.all("""SELECT m.*,q.created_at,q.source original,u.email,u.name owner_name,v.hidden_at FROM studio_quick_jobs q
                JOIN studio_media m ON q.id=m.id JOIN users u ON m.owner_id=u.id JOIN tasks t ON t.id=q.id
                LEFT JOIN task_visibility v ON v.task_id=m.id AND v.viewer_id=m.owner_id
                WHERE t.purged_at IS NULL AND u.role!='retired' AND (? OR (m.owner_id=? AND v.hidden_at IS NULL))
                ORDER BY q.created_at DESC LIMIT 100""",(user['role']=='admin',user['id']))
            return private_history(request, user, [{'id':r['id'],'taskId':r['id'],'ownerId':r['owner_id'],'ownerEmail':r['email'],'ownerName':r['owner_name'],
                'hiddenAt':str(r['hidden_at']) if r['hidden_at'] else None,'url':MEDIA+r['id'],'source':'quick',
                'originalUrl':r['original'] if r['owner_id']==user['id'] else None,
                'prompt':r['name'],'width':r['width'],'height':r['height'],
                'generatedAt':datetime.fromtimestamp(r['created_at'],timezone.utc).isoformat()} for r in rows])
        if route == 'board-video' and request.method == 'POST':
            return await upload_video(self, request, user)
        if route.startswith('board-video/') and request.method in ('GET', 'HEAD'):
            return web.FileResponse(video_source(self, user, request.path))
        if route == 'projects':
            return await self.board.projects(request,user)
        if route.startswith('projects/'):
            return await self.board.route(request,user,route.split('/',1)[1])
        if route == 'board':
            return await self.board.route(request,user)
        if route == 'board-image' and request.method == 'GET':
            path = self.source(user, request.query.get('source'), board=True)
            headers = svg_headers(path)
            if request.query.get('preview') == '1' and not headers:
                path = await preview_path(path,self.root/'previews',560)
                headers['Content-Type'] = 'image/webp'
            return web.FileResponse(path, headers=headers)
        if route == 'upload' and request.method=='POST':
            return await self.upload(user, await self.g.body(request))
        if route == 'jobs' and request.method=='POST':
            return await self.submit(user, await self.g.body(request))
        if route.startswith('jobs/') and request.method=='GET':
            return web.json_response(self.job(user,identifier(route[5:])))
        if route.startswith('media/') and request.method=='GET':
            mid = identifier(route[6:])
            task = self.store.task(mid)
            if user['role'] == 'admin' and task and task['kind']=='quick':
                path = self.root / task['owner_id'] / (mid+'.png')
                if task['purged_at'] or not path.is_file():
                    raise web.HTTPNotFound()
            else:
                path = self.source(user,MEDIA + mid)
            if request.query.get('preview') == '1':
                path = await preview_path(path,self.root/'previews',480)
                return web.FileResponse(path, headers={'Cache-Control':'private, no-cache','Vary':'Cookie'})
            return web.FileResponse(path)
        raise web.HTTPNotFound()

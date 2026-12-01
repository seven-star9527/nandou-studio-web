"""Server-side requests for paid video providers. Create requests are never retried here."""
import asyncio
import base64
import ipaddress
import json
import math
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, FormData, TCPConnector
from aiohttp.helpers import get_env_proxy_for_url
from yarl import URL
from aiohttp.abc import AbstractResolver
from aiohttp.resolver import DefaultResolver
from dotenv import dotenv_values
from yarl import URL


ENDPOINTS = {
    'ark': ('https://ark.cn-beijing.volces.com', 'ARK_API_KEY', '火山方舟', 'Bearer'),
    'apimart': ('https://api.apimart.ai', 'APIMART_API_KEY', 'APIMart', 'Bearer'),
    'minimax': ('https://api.minimax.io', 'MINIMAX_API_KEY', 'MiniMax 国际开放平台', 'Bearer'),
    'minimax-cn': ('https://api.minimax.cn', 'MINIMAX_API_KEY', 'MiniMax 国内开放平台', 'Bearer'),
    'higgsfield': ('https://api.higgsfield.ai', 'HIGGSFIELD_API_KEY', 'Higgsfield API', 'Key'),
}
ARK_TASKS = '/api/v3/contents/generations/tasks'
APIMART_CREATE = '/v1/videos/generations'
ROLES = {'first': 'first_frame', 'last': 'last_frame', 'reference': 'reference_image'}
RATIOS = ('16:9', '9:16', '1:1', '4:3', '3:4', '21:9')
ARK_PIXELS = {
    '480p': (854*480, 480*854, 640*640, 752*560, 560*752, 992*432),
    '720p': (1280*720, 720*1280, 960*960, 1112*834, 834*1112, 1470*630),
    '1080p': (1920*1080, 1080*1920, 1440*1440, 1664*1248, 1248*1664, 2206*946),
    '4K': (3840*2160, 2160*3840, 2880*2880, 3326*2494, 2494*3326, 4398*1886),
}
ARK_RATE = {'480p': 70, '720p': 70, '1080p': 77, '4K': 31}
APIMART_RATE = {'480p': 10, '720p': 10, '1080p': 11, '4K': 4.42856}
MINIMAX_RATE = {
    'minimax': {'480p': .038, '768p': .08, '2K': .13},
    'minimax-cn': {'768p': .50, '2K': .80},
}
MAX_RESULT_BYTES = 512 * 1024 * 1024
ID_PATTERN = re.compile(r'[a-zA-Z0-9_-]{1,128}')


class ProviderError(Exception):
    """Only deliberately written messages in this exception may be returned to the UI."""


class ProviderRejected(ProviderError):
    """The provider returned an explicit rejection before accepting a generation."""


def quote_for(spec):
    name = ENDPOINTS[spec['provider']][2]
    currency = 'CNY' if spec['provider'] in ('ark', 'minimax-cn') else 'USD'
    if spec['provider'] in ('ark', 'apimart'):
        if spec['provider'] == 'ark':
            token_rate = 46 if spec['model'] == 'seedance-flash' else ARK_RATE[spec['resolution']]
        else:
            token_rate = 6.57144 if spec['model'] == 'seedance-flash' else APIMART_RATE[spec['resolution']]
        pixels = ARK_PIXELS[spec['resolution']][RATIOS.index(spec['ratio'])]
        amount = spec['duration'] * pixels * 24 / 1024 * token_rate / 1_000_000
    elif spec['provider'] in MINIMAX_RATE:
        amount = spec['duration'] * MINIMAX_RATE[spec['provider']][spec['resolution']]
    else:
        amount = spec['duration'] * .08
    return {'provider': name, 'currency': currency, 'amount': round(amount, 2)}


def upstream_id(value):
    if type(value) is int:
        value = str(value)
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        raise ProviderError('供应商响应缺少有效任务编号。')
    return value


def public_https(value):
    if not isinstance(value, str) or len(value) > 8192:
        raise ProviderError('供应商媒体链接格式不正确。')
    try:
        parsed = urlsplit(value)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.port not in (None, 443):
            raise ValueError()
        # aiohttp bypasses DNS resolvers for IP literals.
        try:
            address = ipaddress.ip_address(parsed.hostname)
        except ValueError:
            if '.' not in parsed.hostname or not re.fullmatch(r'[A-Za-z0-9.-]+', parsed.hostname):
                raise
        else:
            if not address.is_global:
                raise ValueError()
    except ValueError:
        raise ProviderError('供应商媒体地址必须使用公网 HTTPS。') from None
    return value


class GlobalResolver(AbstractResolver):
    def __init__(self):
        self.resolver = DefaultResolver()

    async def resolve(self, host, port=0, family=0):
        addresses = await self.resolver.resolve(host, port, family)
        if not addresses or any(not ipaddress.ip_address(item['host']).is_global for item in addresses):
            raise OSError('Non-public media address')
        return addresses

    async def close(self):
        await self.resolver.close()


@asynccontextmanager
async def transfer_session():
    resolver = GlobalResolver()
    try:
        connector = TCPConnector(resolver=resolver)
        async with ClientSession(connector=connector, timeout=ClientTimeout(total=150, connect=15)) as client:
            yield client
    finally:
        await resolver.close()


def rejected_message(provider, status):
    name = ENDPOINTS[provider][2]
    hint = {
        400: '请核对素材格式和模型参数。',
        401: '请核对服务端 API Key。',
        402: '请查看供应商账户余额或套餐。',
        403: '请检查模型权限、额度或账户地区。',
        404: '请检查供应商模型开通状态或任务编号。',
        422: '请核对素材格式和模型参数。',
        429: '供应商并发或速率受限，请稍后处理。',
    }.get(status, '请在供应商控制台核对请求。')
    return f'{name}返回 HTTP {status}。{hint}'


def apimart_proxy():
    # Use the operator's HTTPS proxy only for APIMart's fixed API origin.
    try:
        proxy, auth = get_env_proxy_for_url(URL(ENDPOINTS['apimart'][0]))
    except LookupError:
        return {}
    return {'proxy': proxy, 'proxy_auth': auth}


def minimax_payload(result):
    base = result.get('base_resp')
    if isinstance(base, dict) and base.get('status_code', 0) not in (0, '0'):
        code = base.get('status_code')
        if code in (1000, 1001, '1000', '1001'):
            raise ProviderError('MiniMax 响应未确认，请在官方控制台核对。')
        label = str(code) if type(code) is int else '未知'
        raise ProviderRejected('MiniMax 拒绝请求（代码 ' + label + '），请核对 Key、模型权限和余额。')
    return result


class VideoProviders:
    def __init__(self, gateway, env_path):
        self.gateway = gateway
        self.env_path = Path(env_path)
        self.stamp = None
        self.values = {}

    def setting(self, name):
        try:
            modified = self.env_path.stat().st_mtime_ns
            if self.stamp != modified:
                loaded = dotenv_values(self.env_path, encoding='utf-8-sig', interpolate=False)
                names = {entry[1] for entry in ENDPOINTS.values()} | {'VIDEO_SEEDANCE_PROVIDER', 'MINIMAX_API_REGION'}
                self.values = {name: loaded.get(name) for name in names}
                self.stamp = modified
        except OSError:
            self.stamp, self.values = None, {}
        return (os.environ.get(name) or self.values.get(name) or '').strip()

    def seedance_provider(self):
        return 'apimart' if self.setting('VIDEO_SEEDANCE_PROVIDER').lower() == 'apimart' else 'ark'

    def minimax_provider(self):
        return 'minimax-cn' if self.setting('MINIMAX_API_REGION').lower() == 'cn' else 'minimax'

    def key(self, provider):
        value = self.setting(ENDPOINTS[provider][1])
        return value if 8 <= len(value) <= 2048 and value.isascii() and not any(char.isspace() for char in value) else ''

    async def request(self, provider, method, path, payload=None, params=None, *, form=None):
        base, variable, label, scheme = ENDPOINTS[provider]
        key = self.key(provider)
        if not key:
            raise ProviderRejected(f'请在网关环境中配置 {variable}。')
        async with self.gateway.client.request(
            method, base + path, headers={'Authorization': scheme + ' ' + key, 'Accept': 'application/json'},
            json=payload, data=form, params=params, allow_redirects=False, timeout=ClientTimeout(total=45, connect=12),
            **(apimart_proxy() if provider == 'apimart' else {}),
        ) as response:
            if response.status < 200 or response.status >= 300:
                message = rejected_message(provider, response.status)
                if 400 <= response.status < 500 and response.status not in (408, 409, 425):
                    raise ProviderRejected(message)
                raise ProviderError(message)
            raw = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                raw.extend(chunk)
                if len(raw) > 1024 * 1024:
                    raise ProviderError('供应商响应体过大。')
        try:
            result = json.loads(raw)
        except (ValueError, UnicodeError):
            raise ProviderError('供应商返回的任务响应不是有效 JSON。') from None
        if not isinstance(result, dict):
            raise ProviderError(f'{label}返回了未知结构。')
        return minimax_payload(result) if provider in MINIMAX_RATE else result

    async def upload_higgsfield(self, image):
        signed = await self.request('higgsfield', 'POST', '/files/generate-upload-url', {'content_type': 'image/jpeg'})
        upload = public_https(signed.get('upload_url'))
        public = public_https(signed.get('public_url'))
        headers = signed.get('upload_headers') or {'Content-Type': 'image/jpeg'}
        if not isinstance(headers, dict) or any(
            not isinstance(name, str) or not isinstance(value, str) or name.lower() == 'authorization'
            for name, value in headers.items()
        ):
            raise ProviderRejected('Higgsfield 返回了不可用的素材上传签名。')
        async with transfer_session() as client, client.put(URL(upload, encoded=True), data=image, headers=headers, allow_redirects=False) as response:
            if not 200 <= response.status < 300:
                raise ProviderRejected(f'Higgsfield 素材上传失败（HTTP {response.status}）。')
        return public

    async def prepare(self, spec, images):
        """Build the provider request and upload references if required."""
        provider = spec['provider']
        if provider == 'apimart':
            data = {'model': spec['sku'], 'resolution': spec['resolution'].lower(), 'return_last_frame': True}
            if spec.get('provider_draft'):
                data['draft_task_id'] = spec['provider_draft']
                return APIMART_CREATE, data
            data.update(prompt=spec['original_prompt'], size='adaptive' if spec['input'] in ('first', 'frames') else spec['ratio'],
                        duration=spec['duration'], generate_audio=spec['audio'])
            if spec['draft']:
                data['draft'] = True
            if spec['input'] == 'reference':
                data['omni_reference_task_type'] = 'reference'
            if images:
                data['image_with_roles'] = []
                for role, image in images.items():
                    form = FormData()
                    form.add_field('file', image, filename='studio-reference.jpg', content_type='image/jpeg')
                    result = await self.request(provider, 'POST', '/v1/uploads/images', params={'retention_days': 3}, form=form)
                    data['image_with_roles'].append({'role': ROLES[role], 'url': public_https(result.get('url'))})
            return APIMART_CREATE, data
        if provider == 'higgsfield':
            refs = {}
            for role, image in images.items():
                refs[role] = await self.upload_higgsfield(image)
            modes = {'text': 'text-to-video', 'first': 'image-to-video', 'frames': 'image-to-video'}
            data = {'prompt': spec['original_prompt'], 'resolution': '1080p', 'aspect_ratio': spec['ratio'],
                    'duration': spec['duration'], 'generate_audio': spec['audio']}
            if 'first' in refs:
                data['image_url'] = refs['first']
            if 'last' in refs:
                data['end_image_url'] = refs['last']
            return '/sand/magi-2/' + modes[spec['input']], data
        resolution = spec['resolution']
        if provider == 'ark' and spec.get('provider_draft'):
            return ARK_TASKS, {'model': spec['sku'], 'content': [{'type': 'draft_task', 'draft_task': {'id': spec['provider_draft']}}],
                               'resolution': resolution.lower(), 'return_last_frame': True}
        content = [{'type': 'text', 'text': spec['original_prompt']}]
        for role, value in images.items():
            url = 'data:image/jpeg;base64,' + base64.b64encode(value).decode('ascii')
            content.append({'type': 'image_url', 'image_url': {'url': url}, 'role': ROLES[role]})
        data = {'model': spec['sku'], 'content': content,
                'ratio': 'adaptive' if spec['input'] in ('first', 'frames') else spec['ratio'],
                'resolution': resolution.lower() if provider == 'ark' else resolution.upper(),
                'duration': spec['duration'], 'generate_audio': spec['audio']}
        if provider == 'ark':
            if spec['draft']:
                data['draft'] = True
            else:
                data['return_last_frame'] = True
            if spec['input'] == 'reference':
                data['omni_reference_task_type'] = 'reference'
        return ARK_TASKS if provider == 'ark' else '/v2/video_generation', data

    async def create(self, provider, path, payload):
        result = await self.request(provider, 'POST', path, payload)
        if provider == 'apimart':
            tasks = result.get('data')
            value = tasks[0].get('task_id') if isinstance(tasks, list) and tasks and isinstance(tasks[0], dict) else None
            return upstream_id(value)
        field = 'task_id' if provider in MINIMAX_RATE else 'id' if provider == 'ark' else 'request_id'
        return upstream_id(result.get(field))

    async def poll(self, spec):
        provider = spec['provider']
        ticket = upstream_id(spec['provider_task'])
        if provider == 'apimart':
            result = await self.request(provider, 'GET', '/v1/tasks/' + ticket)
            task = result.get('data') or {}
            videos = (task.get('result') or {}).get('videos') or []
            urls = videos[0].get('url') if videos else None
            cost = task.get('cost')
            cost = cost if type(cost) in (int, float) and math.isfinite(cost) and cost >= 0 else None
            return task.get('status'), urls[0] if isinstance(urls, list) and urls else None, cost
        if provider == 'ark':
            result = await self.request(provider, 'GET', ARK_TASKS + '/' + ticket)
            status = result.get('status')
            url = (result.get('content') or {}).get('video_url')
            usage = result.get('usage') or {}
            tokens = usage.get('completion_tokens')
            rate = 46 if spec['model'] == 'seedance-flash' else ARK_RATE[spec['resolution']]
            usage_cost = round(tokens * rate / 1_000_000, 2) if type(tokens) is int and tokens > 0 else None
            return status, url, usage_cost
        if provider in MINIMAX_RATE:
            result = await self.request(provider, 'GET', '/v2/query/video_generation/' + ticket)
            task = result.get('task') or result
            usage = task.get('usage') or {}
            seconds = usage.get('output_seconds')
            usage_cost = round(seconds * MINIMAX_RATE[provider][spec['resolution']], 2) if type(seconds) in (int, float) and 0 < seconds < 60 else None
            return task.get('status'), (task.get('content') or {}).get('url'), usage_cost
        result = await self.request(provider, 'GET', '/requests/' + ticket + '/status')
        return result.get('status'), (result.get('video') or {}).get('url'), None

    async def download(self, value, target):
        async with transfer_session() as client:
            for _ in range(4):
                url = public_https(value)
                async with client.get(URL(url, encoded=True), allow_redirects=False) as response:
                    if response.status in (301, 302, 303, 307, 308):
                        value = str(response.url.join(URL(response.headers.get('Location', ''), encoded=True)))
                        continue
                    if response.status != 200:
                        raise ProviderError(f'供应商视频下载失败（HTTP {response.status}）。')
                    if response.content_length and response.content_length > MAX_RESULT_BYTES:
                        raise ProviderError('供应商视频超过本地转存上限。')
                    size = 0
                    with target.open('wb') as output:
                        async for chunk in response.content.iter_chunked(256 * 1024):
                            size += len(chunk)
                            if size > MAX_RESULT_BYTES:
                                raise ProviderError('供应商视频超过本地转存上限。')
                            await asyncio.to_thread(output.write, chunk)
                    return
        raise ProviderError('供应商视频链接重定向过多。')

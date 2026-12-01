"""Read-only, administrator-facing billing data. Never return provider response bodies."""
import asyncio
import json
import math
import time
from datetime import datetime, timezone

from aiohttp import ClientError, ClientTimeout

from .video_providers import apimart_proxy


def number(value):
    return value if type(value) in (int, float) and 0 <= value <= 10**16 and math.isfinite(value) else None


def apimart_balance(label, *, configured=True, account=None, token=None, unlimited=False, checked_at=None):
    if not configured:
        account, token, unlimited, checked_at = None, None, False, None
    account, token = number(account), number(token)
    available = (account if unlimited else min(account, token)) if account is not None and (unlimited or token is not None) else None
    return {'label': label, 'account': account, 'available': available, 'token': token, 'unlimited': bool(unlimited),
            'state': 'not_configured' if not configured else 'ready' if available is not None else
                     'partial' if account is not None or token is not None or unlimited else 'unavailable',
            'checked_at': checked_at}


class ProviderBalances:
    def __init__(self, gateway):
        self.g = gateway
        self.inflight = None
        self.cached = None
        self.expires_at = 0

    async def snapshot(self, user):
        if self.cached is not None and time.monotonic() < self.expires_at:
            return self.cached
        if self.inflight is None or self.inflight.done():
            self.inflight = asyncio.create_task(self.read(user))
        return await asyncio.shield(self.inflight)

    async def close(self):
        if self.inflight and not self.inflight.done():
            self.inflight.cancel()
            await asyncio.gather(self.inflight, return_exceptions=True)

    async def read(self, user):
        video = self.g.video.providers
        credits = [self.image_balance(user)]
        if video.seedance_provider() == 'apimart':
            credits.append(self.video_balance(video.key('apimart')))
        self.cached = {'apimart': await asyncio.gather(*credits),
                       'minimax_region': 'cn' if video.minimax_provider() == 'minimax-cn' else 'global'}
        self.expires_at = time.monotonic() + 5
        return self.cached

    async def image_balance(self, user):
        try:
            value = await asyncio.wait_for(self.g.upstream_api(user, 'GetStudioCloudAccount'), 12)
            if not isinstance(value, dict):
                raise ValueError('Invalid balance response')
            checked = value.get('checked_utc')
            checked = datetime.fromisoformat(checked.replace('Z', '+00:00')).isoformat() if isinstance(checked, str) and len(checked) <= 48 else None
            return apimart_balance('图片渠道', configured=value.get('configured') is not False,
                                   account=value.get('account_credits'), token=value.get('token_credits'),
                                   unlimited=value.get('token_unlimited') is True, checked_at=checked)
        except (TimeoutError, ClientError, OSError, ValueError, KeyError):
            return apimart_balance('图片渠道')

    async def video_balance(self, key):
        if not key:
            return apimart_balance('视频渠道', configured=False)

        async def read_balance(path):
            try:
                async with self.g.client.get('https://api.apimart.ai/v1/' + path,
                    headers={'Authorization': 'Bearer ' + key, 'Accept': 'application/json'},
                    allow_redirects=False, timeout=ClientTimeout(total=9, connect=5), **apimart_proxy()) as response:
                    if response.status != 200:
                        return {}
                    payload = bytearray()
                    async for chunk in response.content.iter_chunked(8192):
                        payload.extend(chunk)
                        if len(payload) > 65536:
                            return {}
                    value = json.loads(payload)
                    return value if isinstance(value, dict) and value.get('success') is True else {}
            except (TimeoutError, ClientError, OSError, ValueError):
                return {}

        account, token = await asyncio.gather(read_balance('user/balance'), read_balance('balance'))
        return apimart_balance('视频渠道', account=account.get('remain_credits'), token=token.get('remain_credits'),
                               unlimited=token.get('unlimited_quota') is True,
                               checked_at=datetime.now(timezone.utc).isoformat() if account or token else None)

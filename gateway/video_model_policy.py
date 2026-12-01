"""Server-side limits on new video requests, backed by revisioned per-model settings."""
import json

from .model_management import ModelPolicyError


CHOICES = ('resolutions', 'ratios', 'inputs')


class VideoModelPolicies:
    def __init__(self, store):
        self.store = store
        with store.db:
            store.db.execute('''CREATE TABLE IF NOT EXISTS studio_video_model_policy
                (model TEXT PRIMARY KEY, revision INTEGER NOT NULL, settings TEXT NOT NULL)''')

    def entry(self, model, supported):
        row = self.store.one('SELECT revision,settings FROM studio_video_model_policy WHERE model=?', (model,))
        defaults = {key: supported[key] for key in ('max_seconds', *CHOICES)}
        saved = json.loads(row['settings']) if row else {}
        policy = {**defaults, 'enabled': True, **saved}
        policy['max_seconds'] = min(policy['max_seconds'], supported['max_seconds'])
        for key in CHOICES:
            policy[key] = [value for value in supported[key] if value in policy[key]]
        return {'id': model, 'supported': defaults, 'policy': policy, 'revision': row['revision'] if row else 0}

    def effective(self, model, supported):
        policy = self.entry(model, supported)['policy']
        enabled = policy['enabled'] and all(policy[key] for key in CHOICES)
        resolution = supported['default_resolution']
        choices = policy['resolutions'] or supported['resolutions']
        return {**supported, **policy, 'enabled': bool(enabled),
                'default_resolution': resolution if resolution in choices else choices[0]}

    def save(self, model, supported, revision, policy):
        if type(revision) is not int or revision < 0 or not isinstance(policy, dict) or set(policy) != {'enabled', 'max_seconds', *CHOICES}:
            raise ModelPolicyError('模型配置格式无效。', 'video_model_invalid', 400)
        if type(policy['enabled']) is not bool or type(policy['max_seconds']) is not int or not 4 <= policy['max_seconds'] <= supported['max_seconds']:
            raise ModelPolicyError('请选择有效的视频时长上限。', 'video_model_invalid', 400)
        for key in CHOICES:
            selection = policy[key]
            if not isinstance(selection, list) or not selection or any(type(v) is not str or v not in supported[key] for v in selection):
                raise ModelPolicyError('分辨率、画幅和输入方式各需保留至少一项受支持的选项。', 'video_model_invalid', 400)
        # Persist only user restrictions. Unrestricted fields can grow with the provider catalog.
        settings = {'enabled': policy['enabled']}
        if policy['max_seconds'] != supported['max_seconds']:
            settings['max_seconds'] = policy['max_seconds']
        for key in CHOICES:
            values = [value for value in supported[key] if value in policy[key]]
            if values != supported[key]:
                settings[key] = values
        with self.store.db:
            self.store.db.execute('BEGIN IMMEDIATE')
            row = self.store.one('SELECT revision FROM studio_video_model_policy WHERE model=?', (model,))
            if (row['revision'] if row else 0) != revision:
                raise ModelPolicyError('模型配置已在另一个窗口修改，请刷新后重试。', 'video_model_conflict', 409)
            self.store.db.execute('''INSERT INTO studio_video_model_policy VALUES(?,?,?)
                ON CONFLICT(model) DO UPDATE SET revision=excluded.revision, settings=excluded.settings''',
                (model, revision+1, json.dumps(settings)))


def enforce_policy(model, options):
    if not model['enabled']:
        raise ModelPolicyError('管理员已暂停此视频模型，请选择其他模型。', 'video_model_disabled', 409)
    if (type(options.get('duration')) is not int or not 4 <= options['duration'] <= model['max_seconds']
            or any(options.get(field) not in model[key] for field, key in (('resolution','resolutions'), ('ratio','ratios'), ('input','inputs')))):
        raise ModelPolicyError('当前参数不在模型开放范围内，请检查时长、画幅、分辨率和输入方式。', 'video_model_restricted', 400)

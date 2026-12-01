"""Small, transactional account/task ledger; image bytes remain in Swarm output."""
import hashlib
import hmac
import json
import secrets
import sqlite3
import time
import uuid
from pathlib import Path


TERMINAL = {"completed", "failed", "cancelled", "interrupted"}


def password_hash(password):
    salt = secrets.token_bytes(16)
    value = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return "scrypt$" + salt.hex() + "$" + value.hex()


def password_valid(password, encoded):
    try:
        algorithm, salt, expected = encoded.split("$")
        value = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1, dklen=32)
        return algorithm == "scrypt" and hmac.compare_digest(value.hex(), expected)
    except (ValueError, TypeError):
        return False


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS users(
          id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL, role TEXT NOT NULL, swarm_id TEXT NOT NULL UNIQUE,
          created_at REAL NOT NULL, last_seen REAL, last_ip TEXT);
        CREATE TABLE IF NOT EXISTS login_sessions(
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS password_resets(
          user_id TEXT PRIMARY KEY REFERENCES users(id), code_hash TEXT NOT NULL, expires_at REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS backend_sessions(
          session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id));
        CREATE TABLE IF NOT EXISTS generation_presets(
          owner_id TEXT PRIMARY KEY REFERENCES users(id), entries TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks(
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL,
          model TEXT, status TEXT NOT NULL, requested INTEGER, completed INTEGER NOT NULL DEFAULT 0,
          started_at REAL NOT NULL, ended_at REAL, seconds REAL, credits REAL,
          fingerprint TEXT, record_json TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE IF NOT EXISTS artifacts(
          url TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
          owner_id TEXT NOT NULL REFERENCES users(id), disk_path TEXT NOT NULL,
          metadata TEXT, created_at REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS task_visibility(
          viewer_id TEXT NOT NULL REFERENCES users(id), task_id TEXT NOT NULL REFERENCES tasks(id),
          hidden_at REAL NOT NULL, PRIMARY KEY(viewer_id,task_id));
        CREATE TABLE IF NOT EXISTS access_events(
          id INTEGER PRIMARY KEY, user_id TEXT REFERENCES users(id), at REAL NOT NULL,
          ip TEXT NOT NULL, event TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS task_owner ON tasks(owner_id,started_at);
        CREATE INDEX IF NOT EXISTS artifact_task ON artifacts(task_id);
        """)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in self.db.execute("PRAGMA table_info(users)")}
            if "name" not in columns:
                self.db.execute("ALTER TABLE users ADD COLUMN name TEXT NOT NULL DEFAULT ''")
            if "video_access" not in columns:
                self.db.execute("ALTER TABLE users ADD COLUMN video_access INTEGER NOT NULL DEFAULT 0")
                self.db.execute("ALTER TABLE users ADD COLUMN video_access_revision INTEGER NOT NULL DEFAULT 0")
            if "nandou_identity" not in columns:
                self.db.execute("ALTER TABLE users ADD COLUMN nandou_identity TEXT")
            self.db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_users_nandou_identity
                ON users(nandou_identity) WHERE nandou_identity IS NOT NULL""")
            self.db.execute("""UPDATE users SET nandou_identity=email
                WHERE nandou_identity IS NULL AND email LIKE 'nandou:%' AND role!='retired'""")
            task_columns = {row["name"] for row in self.db.execute("PRAGMA table_info(tasks)")}
            if "purged_at" not in task_columns:
                self.db.execute("ALTER TABLE tasks ADD COLUMN purged_at REAL")
                self.db.execute("ALTER TABLE tasks ADD COLUMN purge_finished_at REAL")

    def close(self):
        self.db.close()

    def one(self, sql, args=()):
        row = self.db.execute(sql, args).fetchone()
        return dict(row) if row else None

    def all(self, sql, args=()):
        return [dict(row) for row in self.db.execute(sql, args)]

    def user(self, email):
        return self.one("SELECT * FROM users WHERE email=?", (email,))

    def video_members(self):
        return self.all("""SELECT id, name, role, CASE WHEN password_hash='hosted' THEN '' ELSE email END email,
            password_hash='hosted' hosted, video_access enabled, video_access_revision revision
            FROM users WHERE role!='retired' ORDER BY created_at, id""")

    def set_video_access(self, changes, actor, ip):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            for uid, _, revision in changes:
                member = self.one("SELECT video_access_revision FROM users WHERE id=? AND role!='retired'", (uid,))
                if not member:
                    return "missing"
                if member["video_access_revision"] != revision:
                    return "conflict"
            now = time.time()
            for uid, enabled, _ in changes:
                changed = self.db.execute("""UPDATE users SET video_access=?, video_access_revision=video_access_revision+1
                    WHERE id=? AND video_access!=?""", (enabled, uid, enabled))
                if not changed.rowcount:
                    continue
                action = "granted" if enabled else "revoked"
                self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                                (actor, now, ip, f"video_access_{action}:{uid}"))
                if not enabled:
                    self.db.execute("""UPDATE tasks SET status='failed', ended_at=?, seconds=?-started_at,
                        record_json=json_set(record_json,'$.error','视频创作权限已收回，排队任务已停止。')
                        WHERE owner_id=? AND kind='video' AND status='queued'""", (now, now, uid))

    def _insert_user(self, email, encoded, role, name, now):
        uid = uuid.uuid4().hex
        swarm_id = "local" if role == "admin" else "nd_" + uid
        self.db.execute("INSERT INTO users(id,email,password_hash,role,swarm_id,created_at,name) VALUES(?,?,?,?,?,?,?)",
                        (uid, email, encoded, role, swarm_id, now, name))
        return uid

    def create_user(self, email, encoded, role="user", name=""):
        with self.db:
            self._insert_user(email, encoded, role, name, time.time())
        return self.user(email)

    def invite_user(self, email, name, actor, ip):
        now = time.time()
        with self.db:
            uid = self._insert_user(email, f"reset${uuid.uuid4().hex}", "user", name, now)
            result = self._set_password_reset(uid, now)
            self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                            (actor, now, ip, f"account_created:{uid}"))
        return result

    def hosted_user(self, organization_id, subject, name):
        """解析南斗身份对应的 Studio 账号（不按未验证邮箱自动合并；合并已有老账号须走密码验证）。"""
        identity = f"nandou:{organization_id}:{subject}"
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            account = self.one(
                "SELECT * FROM users WHERE (nandou_identity=? OR email=?) AND role!='retired'",
                (identity, identity),
            )
            if account:
                updates = {}
                if account.get("nandou_identity") != identity:
                    updates["nandou_identity"] = identity
                if account["password_hash"] == "hosted" and account["name"] != name:
                    updates["name"] = name
                if updates:
                    self.db.execute(
                        "UPDATE users SET " + ",".join(f"{k}=?" for k in updates) + " WHERE id=?",
                        (*updates.values(), account["id"]),
                    )
                return self.one("SELECT * FROM users WHERE id=?", (account["id"],))

            uid = uuid.uuid4().hex
            self.db.execute(
                """INSERT INTO users(id,email,password_hash,role,swarm_id,created_at,name,nandou_identity)
                   VALUES(?,?,'hosted','user',?,?,?,?)""",
                (uid, identity, "nd_" + uid, time.time(), name, identity),
            )
            return self.one("SELECT * FROM users WHERE id=?", (uid,))

    def bind_existing_account(self, hosted_uid, target_id, ip):
        """经原有 Studio 密码核验后，将南斗免登身份绑定至老账号，完整迁移任务、隐藏态、Agent 会话与预设。"""
        now = time.time()
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            current = self.one("SELECT * FROM users WHERE id=? AND role='user'", (hosted_uid,))
            target = self.one("SELECT * FROM users WHERE id=? AND role='user'", (target_id,))
            if not current or not target or current["id"] == target["id"]:
                return None, "invalid_account"
            identity = current.get("nandou_identity") or (current["email"] if str(current["email"]).startswith("nandou:") else None)
            if not identity or current["password_hash"] != "hosted":
                return None, "already_standalone"
            if target.get("nandou_identity") and target["nandou_identity"] != identity:
                return None, "target_already_bound"

            self.db.execute("UPDATE tasks SET owner_id=? WHERE owner_id=?", (target["id"], current["id"]))
            self.db.execute("UPDATE artifacts SET owner_id=? WHERE owner_id=?", (target["id"], current["id"]))
            self.db.execute(
                """INSERT OR IGNORE INTO task_visibility(viewer_id, task_id, hidden_at)
                   SELECT ?, task_id, hidden_at FROM task_visibility WHERE viewer_id=?""",
                (target["id"], current["id"]),
            )
            self.db.execute("DELETE FROM task_visibility WHERE viewer_id=?", (current["id"],))

            # 合并生成预设列表（老账号预设优先保留，补充临时账号新增的不重复项）
            cur_presets_row = self.one("SELECT entries FROM generation_presets WHERE owner_id=?", (current["id"],))
            if cur_presets_row:
                tgt_presets_row = self.one("SELECT entries FROM generation_presets WHERE owner_id=?", (target["id"],))
                try:
                    cur_entries = json.loads(cur_presets_row["entries"])
                    tgt_entries = json.loads(tgt_presets_row["entries"]) if tgt_presets_row else []
                    if isinstance(cur_entries, list) and isinstance(tgt_entries, list):
                        seen_ids = {item.get("id") for item in tgt_entries if isinstance(item, dict) and item.get("id")}
                        merged_entries = list(tgt_entries) + [
                            item for item in cur_entries
                            if isinstance(item, dict) and item.get("id") not in seen_ids
                        ]
                        self.db.execute(
                            """INSERT INTO generation_presets(owner_id, entries) VALUES(?, ?)
                               ON CONFLICT(owner_id) DO UPDATE SET entries=excluded.entries""",
                            (target["id"], json.dumps(merged_entries, ensure_ascii=False)),
                        )
                except (ValueError, TypeError):
                    pass
                self.db.execute("DELETE FROM generation_presets WHERE owner_id=?", (current["id"],))

            existing_tables = {
                row["name"]
                for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
            for optional_owner_table in (
                "agent_chats",
                "studio_media",
                "studio_quick_jobs",
                "studio_compare_boards",
                "studio_canvas_projects",
            ):
                if optional_owner_table in existing_tables:
                    self.db.execute(
                        f"UPDATE {optional_owner_table} SET owner_id=? WHERE owner_id=?",
                        (target["id"], current["id"]),
                    )
            if "agent_memories" in existing_tables:
                self.db.execute(
                    """INSERT OR IGNORE INTO agent_memories(owner_id, text, updated_at)
                       SELECT ?, text, updated_at FROM agent_memories WHERE owner_id=?""",
                    (target["id"], current["id"]),
                )
                self.db.execute("DELETE FROM agent_memories WHERE owner_id=?", (current["id"],))

            merged_video = 1 if (current.get("video_access") or target.get("video_access")) else 0
            retired_email = f"retired:{current['id']}:{identity}"
            self.db.execute(
                "UPDATE users SET role='retired', email=?, nandou_identity=NULL WHERE id=?",
                (retired_email, current["id"]),
            )
            self.db.execute("DELETE FROM login_sessions WHERE user_id=?", (current["id"],))
            self.db.execute("DELETE FROM backend_sessions WHERE user_id=?", (current["id"],))
            self.db.execute(
                """UPDATE users
                   SET nandou_identity=?,
                       video_access=?,
                       name=CASE WHEN name='' THEN ? ELSE name END
                   WHERE id=?""",
                (identity, merged_video, current["name"], target["id"]),
            )
            self.db.execute(
                "INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                (target["id"], now, ip, f"nandou_bound_from:{current['id']}"),
            )
            return self.one("SELECT * FROM users WHERE id=?", (target["id"],)), None

    def bind_name(self, uid, name):
        with self.db:
            self.db.execute("UPDATE users SET name=? WHERE id=? AND name='' AND role!='admin'", (name, uid))
            return self.one("SELECT * FROM users WHERE id=?", (uid,))

    def session(self, token):
        return self.one("SELECT u.* FROM login_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.role!='retired'",
                        (token_hash(token), time.time())) if token else None

    def login(self, uid):
        token = secrets.token_urlsafe(48)
        with self.db:
            self.db.execute("DELETE FROM login_sessions WHERE expires_at<?", (time.time(),))
            self.db.execute("INSERT INTO login_sessions VALUES(?,?,?)", (token_hash(token), uid, time.time() + 86400 * 7))
        return token

    def revoke(self, uid):
        with self.db:
            self.db.execute("DELETE FROM login_sessions WHERE user_id=?", (uid,))
            self.db.execute("DELETE FROM backend_sessions WHERE user_id=?", (uid,))

    def change_password(self, uid, previous, encoded, token, ip):
        keep = token_hash(token)
        now = time.time()
        with self.db:
            updated = self.db.execute("""UPDATE users SET password_hash=? WHERE id=? AND password_hash=?
                AND EXISTS (SELECT 1 FROM login_sessions WHERE user_id=? AND token_hash=? AND expires_at>?)""",
                                      (encoded, uid, previous, uid, keep, now))
            if updated.rowcount != 1:
                return False
            self.db.execute("DELETE FROM login_sessions WHERE user_id=? AND token_hash!=?", (uid, keep))
            self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                            (uid, now, ip, "password_changed"))
        return True

    def _set_password_reset(self, uid, now):
        code = secrets.token_urlsafe(24)
        expires_at = now + 30 * 60
        self.db.execute("""INSERT INTO password_resets(user_id,code_hash,expires_at) VALUES(?,?,?)
            ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at""",
                        (uid, token_hash(code), expires_at))
        return {"code": code, "expires_at": expires_at}

    def issue_password_reset(self, uid, actor, ip):
        now = time.time()
        with self.db:
            updated = self.db.execute("UPDATE users SET password_hash=? WHERE id=? AND role!='admin' AND password_hash!='hosted'",
                                      (f"reset${uuid.uuid4().hex}", uid))
            if updated.rowcount != 1:
                return None
            self.db.execute("DELETE FROM login_sessions WHERE user_id=?", (uid,))
            self.db.execute("DELETE FROM backend_sessions WHERE user_id=?", (uid,))
            result = self._set_password_reset(uid, now)
            self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                            (actor, now, ip, f"password_reset_issued:{uid}"))
        return result

    def password_reset_valid(self, uid, code):
        row = self.one("SELECT code_hash FROM password_resets WHERE user_id=? AND expires_at>?", (uid, time.time()))
        return bool(row and hmac.compare_digest(row["code_hash"], token_hash(code)))

    def complete_password_reset(self, uid, code, encoded, ip):
        now = time.time()
        with self.db:
            deleted = self.db.execute("""DELETE FROM password_resets
                WHERE user_id=? AND code_hash=? AND expires_at>?""", (uid, token_hash(code), now))
            if deleted.rowcount != 1:
                return False
            self.db.execute("UPDATE users SET password_hash=? WHERE id=?", (encoded, uid))
            self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)",
                            (uid, now, ip, "password_reset_completed"))
        return True

    def touch(self, user, ip, event="visit"):
        now = time.time()
        with self.db:
            self.db.execute("UPDATE users SET last_seen=?,last_ip=? WHERE id=?", (now, ip, user["id"]))
            if event != "visit" or not user["last_seen"] or now - user["last_seen"] > 60:
                self.db.execute("INSERT INTO access_events(user_id,at,ip,event) VALUES(?,?,?,?)", (user["id"], now, ip, event))

    def bind_session(self, sid, uid):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO backend_sessions VALUES(?,?)", (sid, uid))

    def session_owned(self, sid, uid):
        return bool(self.one("SELECT 1 FROM backend_sessions WHERE session_id=? AND user_id=?", (sid, uid)))

    def claim(self, tid, owner, kind, model, requested, fingerprint=None):
        """Global primary key is committed before a potentially paid upstream write."""
        try:
            with self.db:
                self.db.execute("INSERT INTO tasks(id,owner_id,kind,model,status,requested,started_at,fingerprint) VALUES(?,?,?,?,?,?,?,?)",
                                (tid, owner, kind, model, "initializing", requested, time.time(), fingerprint))
            return True
        except sqlite3.IntegrityError:
            return False

    def task(self, tid):
        return self.one("SELECT t.*,u.email owner_email,u.name owner_name,v.hidden_at FROM tasks t JOIN users u ON u.id=t.owner_id LEFT JOIN task_visibility v ON v.task_id=t.id AND v.viewer_id=t.owner_id WHERE t.id=?", (tid,))

    def task_visible(self, task, user):
        return bool(task and not task.get("purged_at") and (user["role"] == "admin" or task["owner_id"] == user["id"] and not task.get("hidden_at")))

    def update_task(self, tid, **fields):
        allowed = {"model", "status", "requested", "completed", "started_at", "ended_at", "seconds", "credits", "record_json"}
        assert fields and set(fields) <= allowed
        # The user's submitted brief is immutable across upstream polling and recovery.
        if "record_json" in fields:
            previous = self.one("SELECT record_json FROM tasks WHERE id=?", (tid,))
            original = json.loads(previous["record_json"]).get("original_prompt") if previous else None
            if isinstance(original, str):
                record = json.loads(fields["record_json"])
                record["original_prompt"] = original
                fields["record_json"] = json.dumps(record, ensure_ascii=False)
        with self.db:
            self.db.execute("UPDATE tasks SET " + ",".join(key + "=?" for key in fields) + " WHERE id=?", (*fields.values(), tid))

    def artifact(self, url, tid, owner, disk_path, metadata=None):
        # Never allow an upstream response to reassign an existing globally named file.
        existing = self.one("SELECT task_id,owner_id FROM artifacts WHERE url=?", (url,))
        if existing and (existing["task_id"] != tid or existing["owner_id"] != owner):
            raise ValueError("artifact ownership conflict")
        with self.db:
            self.db.execute("INSERT INTO artifacts VALUES(?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET metadata=excluded.metadata",
                            (url, tid, owner, str(disk_path), metadata, time.time()))

    def visible_artifact(self, url, user):
        row = self.one("""SELECT a.*,v.hidden_at FROM artifacts a JOIN tasks t ON t.id=a.task_id
            LEFT JOIN task_visibility v ON v.task_id=a.task_id AND v.viewer_id=a.owner_id WHERE a.url=? AND t.purged_at IS NULL""", (url,))
        return row if row and (user["role"] == "admin" or row["owner_id"] == user["id"] and not row["hidden_at"]) else None

    def hide(self, tid, user):
        task = self.task(tid)
        if not task or task["purged_at"] or task["owner_id"] != user["id"]:
            return "not_found"
        if task["status"] not in TERMINAL:
            return "active"
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO task_visibility VALUES(?,?,?)", (user["id"], tid, time.time()))
        return None

    def public_task(self, record, task):
        value = dict(record)
        value.pop("fingerprint", None)
        value["returned_images"] = len(value.get("images", []))
        value.update(studio_task_id=task["id"], studio_owner_id=task["owner_id"], studio_owner_email=task["owner_email"], studio_owner_name=task["owner_name"], studio_hidden_at=task["hidden_at"])
        # Private results must not escape the authenticated file boundary via CDN fallbacks.
        value["images"] = [{key: val for key, val in image.items() if key != "remote_url"}
                           for image in value.get("images", []) if str(image.get("url", "")).startswith("/studio-results/")]
        return value

    def overview(self):
        users = self.all("""SELECT u.id,CASE WHEN u.password_hash='hosted' THEN '' ELSE u.email END email,
          u.password_hash='hosted' hosted,u.name,u.role,u.created_at,u.last_seen,u.last_ip,
          COUNT(t.id) tasks,COALESCE(SUM(CASE WHEN t.kind<>'video' THEN t.completed ELSE 0 END),0) images,
          CASE WHEN COUNT(t.id)=0 THEN 0 WHEN COUNT(t.credits)<COUNT(t.id) THEN NULL ELSE SUM(t.credits) END credits
          FROM users u LEFT JOIN tasks t ON t.owner_id=u.id WHERE u.role!='retired' GROUP BY u.id ORDER BY u.created_at""")
        tasks = self.all("""SELECT t.id,CASE WHEN u.password_hash='hosted' OR u.role='retired' THEN '' ELSE u.email END owner_email,u.name owner_name,u.role owner_role,t.kind,t.model,t.status,t.requested,t.completed,t.started_at,t.seconds,t.credits,v.hidden_at,t.purged_at,t.purge_finished_at
          FROM tasks t JOIN users u ON u.id=t.owner_id LEFT JOIN task_visibility v ON v.task_id=t.id AND v.viewer_id=t.owner_id ORDER BY t.started_at DESC""")
        summary = {"users": len(users), "tasks": len(tasks), "images": sum(t["completed"] for t in tasks if t["kind"] != "video"),
                   "credits": None if any(t["credits"] is None for t in tasks) else sum(t["credits"] for t in tasks)}
        return {"summary": summary, "users": users, "tasks": tasks,
                "access_events": self.all("SELECT e.at,e.ip,e.event,u.email FROM access_events e LEFT JOIN users u ON u.id=e.user_id ORDER BY e.at DESC LIMIT 300")}

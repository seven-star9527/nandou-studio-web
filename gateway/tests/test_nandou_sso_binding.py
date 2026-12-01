import json
import tempfile
import unittest
from pathlib import Path

from gateway.store import Store, password_hash


class NandouSsoBindingTests(unittest.TestCase):
    """验证南斗 Studio 账号隔离（禁止未验证邮箱自动合并）与经密码核验后的完整资产合并。"""

    def test_does_not_auto_merge_unverified_matching_email(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "studio.sqlite3")
            try:
                designer = store.create_user(
                    "xiaolin@zekun.com",
                    password_hash("secret123"),
                    name="设计小林",
                )
                hosted = store.hosted_user("org-zekun", "uuid-other-person", "同名邮箱测试")
                self.assertNotEqual(hosted["id"], designer["id"])
                self.assertIsNone(store.user("xiaolin@zekun.com").get("nandou_identity"))
            finally:
                store.close()

    def test_bind_existing_account_merges_tasks_visibility_presets_and_preserves_sso(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "studio.sqlite3")
            try:
                old_account = store.create_user(
                    "legacy@zekun.com",
                    password_hash("secret123"),
                    name="老设计师",
                )
                store.claim("task-old", old_account["id"], "cloud", "gpt-image-2.6-flare", 1)
                with store.db:
                    store.db.execute(
                        "INSERT INTO generation_presets(owner_id, entries) VALUES(?, ?)",
                        (old_account["id"], json.dumps([{"id": "p-old", "name": "老预设"}])),
                    )

                temp_hosted = store.hosted_user("org-zekun", "uuid-designer-2", "设计阿杰")
                self.assertNotEqual(temp_hosted["id"], old_account["id"])
                store.claim("task-temp", temp_hosted["id"], "cloud", "gpt-image-2.6-flare", 1)
                store.update_task("task-temp", status="completed")
                store.hide("task-temp", temp_hosted)
                with store.db:
                    store.db.execute(
                        "INSERT INTO generation_presets(owner_id, entries) VALUES(?, ?)",
                        (temp_hosted["id"], json.dumps([{"id": "p-temp", "name": "新预设"}])),
                    )

                merged, err = store.bind_existing_account(temp_hosted["id"], old_account["id"], "127.0.0.1")
                self.assertIsNone(err)
                self.assertEqual(merged["id"], old_account["id"])
                self.assertEqual(merged["nandou_identity"], "nandou:org-zekun:uuid-designer-2")

                # 任务与隐藏状态一并迁移，不会导致已隐藏任务重新暴露
                migrated_task = store.task("task-temp")
                self.assertEqual(migrated_task["owner_id"], old_account["id"])
                self.assertIsNotNone(migrated_task["hidden_at"])
                self.assertFalse(store.task_visible(migrated_task, merged))

                # 双方生成预设合并保留
                presets = json.loads(
                    store.one("SELECT entries FROM generation_presets WHERE owner_id=?", (old_account["id"],))["entries"]
                )
                self.assertEqual([p["id"] for p in presets], ["p-old", "p-temp"])

                # 后续免登直接命中老账号
                reentered = store.hosted_user("org-zekun", "uuid-designer-2", "设计阿杰")
                self.assertEqual(reentered["id"], old_account["id"])
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()

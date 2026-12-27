import importlib.util
from pathlib import Path
import tempfile
import unittest


SPEC = importlib.util.spec_from_file_location("grant_roles", Path(__file__).with_name("grant-roles.py"))
GRANTS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GRANTS)


class RuntimeRolePasswordsTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "secrets.env"

    def write(self, text, mode=0o600):
        self.path.write_text(text)
        self.path.chmod(mode)

    def test_reads_distinct_private_passwords(self):
        self.write(f"AUTH_DB_PASSWORD={'a' * 64}\nHISTORY_DB_PASSWORD={'b' * 64}\n")
        self.assertEqual(len(GRANTS.load_passwords(self.path)), 2)

    def test_rejects_reused_or_malformed_passwords(self):
        for value in ("a" * 64, "not-a-hex-password"):
            self.write(f"AUTH_DB_PASSWORD={'a' * 64}\nHISTORY_DB_PASSWORD={value}\n")
            with self.assertRaises(ValueError):
                GRANTS.load_passwords(self.path)

    def test_rejects_nonprivate_or_duplicate_secrets(self):
        self.write(f"AUTH_DB_PASSWORD={'a' * 64}\nHISTORY_DB_PASSWORD={'b' * 64}\n", 0o644)
        with self.assertRaises(ValueError):
            GRANTS.load_passwords(self.path)
        self.write(f"AUTH_DB_PASSWORD={'a' * 64}\nAUTH_DB_PASSWORD={'b' * 64}\nHISTORY_DB_PASSWORD={'c' * 64}\n")
        with self.assertRaises(ValueError):
            GRANTS.load_passwords(self.path)

    def test_sql_error_reports_only_sqlstate(self):
        self.assertEqual(GRANTS.sql_error('ERROR: 42501\nDETAIL: secret-password'), 'SQLSTATE 42501')
        self.assertEqual(GRANTS.sql_error('ERROR: secret-password'), 'no SQLSTATE available')

    def test_auth_grants_list_the_supported_tables(self):
        sql = GRANTS.grants({"AUTH_DB_PASSWORD": "a" * 64, "HISTORY_DB_PASSWORD": "b" * 64})
        self.assertIn("GRANT SELECT, INSERT ON auth.users, auth.refresh_tokens, auth.contacts, auth.user_avatars", sql)
        self.assertNotIn("ALL TABLES IN SCHEMA auth", sql)
        self.assertIn("auth_schema_migrations WHERE version = 5 AND NOT dirty", sql)
        self.assertIn("GRANT UPDATE (origin) ON auth.contacts TO production_auth;", sql)
        self.assertNotIn("GRANT UPDATE ON auth.contacts", sql)
        self.assertIn("GRANT UPDATE (incoming_message_mode) ON auth.users TO production_auth;", sql)
        self.assertIn("GRANT SELECT ON auth.dm_policy_activation TO production_auth;", sql)
        self.assertIn("GRANT UPDATE (revision) ON auth.contact_revisions TO production_auth;", sql)
        self.assertNotIn("GRANT UPDATE ON auth.users", sql)
        self.assertNotIn("GRANT INSERT ON auth.dm_policy_activation", sql)
        self.assertNotIn("GRANT UPDATE ON auth.dm_policy_activation", sql)

    def test_history_grants_follow_latest_clean_schema(self):
        repo = Path(__file__).resolve().parents[2]
        versions = repo.joinpath("services/history/migrations").glob("*.up.sql")
        latest = max(int(path.name.split("_", 1)[0]) for path in versions)
        sql = GRANTS.grants({"AUTH_DB_PASSWORD": "a" * 64, "HISTORY_DB_PASSWORD": "b" * 64})
        self.assertIn(f"history_schema_migrations WHERE version = {latest} AND NOT dirty", sql)
        self.assert_link_grants(sql, "production_history")

    def test_qa_runtime_uses_the_same_narrow_group_link_grants(self):
        deploy = Path(__file__).resolve().parents[1]
        self.assert_link_grants(deploy.joinpath("qa-staging/init.sql").read_text(), "qa_history")

    def assert_link_grants(self, sql, role):
        self.assertIn(
            f"GRANT SELECT, INSERT ON history.group_invite_commands, history.group_join_commands TO {role};", sql
        )
        self.assertIn(
            f"GRANT SELECT, INSERT, UPDATE (token, revision) ON history.group_links TO {role};", sql
        )
        self.assertNotRegex(sql, r"GRANT [^;]*DELETE[^;]*(group_links|group_join_commands)")
        self.assertNotRegex(sql, r"GRANT [^;]*UPDATE[^;(]* ON history\.group_links")


    def test_message_edit_acl_is_execute_only(self):
        sql = GRANTS.grants({"AUTH_DB_PASSWORD": "a" * 64, "HISTORY_DB_PASSWORD": "b" * 64})
        self.assertIn("history_schema_migrations WHERE version = 16 AND NOT dirty", sql)
        self.assertIn("history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean) TO production_history", sql)
        self.assertNotIn("history.message_original_send_fingerprints", sql)
        self.assertNotIn("history.message_edit_gate", sql)
        self.assertNotIn("GRANT UPDATE (body)", sql)
        self.assertNotIn("history.record_message_mutation", sql)


if __name__ == "__main__":
    unittest.main()

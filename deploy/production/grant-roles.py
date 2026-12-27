#!/usr/bin/env python3
"""Create production runtime roles after the verified initial migrations."""

import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

from diagnostics import OperationError, run_checked


def load_passwords(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise ValueError("secrets file must be owned by this user with mode 0600")
    values = {}
    for line in path.read_text().splitlines():
        name, separator, value = line.partition("=")
        if separator and name in ("AUTH_DB_PASSWORD", "HISTORY_DB_PASSWORD"):
            if name in values or not re.fullmatch(r"[0-9a-f]{64}", value):
                raise ValueError("invalid or duplicate runtime password")
            values[name] = value
    if len(values) != 2 or values["AUTH_DB_PASSWORD"] == values["HISTORY_DB_PASSWORD"]:
        raise ValueError("two distinct runtime passwords are required")
    return values


def grants(passwords):
    return f"""\\set ON_ERROR_STOP on
\\set auth_password '{passwords['AUTH_DB_PASSWORD']}'
\\set history_password '{passwords['HISTORY_DB_PASSWORD']}'
BEGIN;
DO $$ BEGIN
  -- The initial release supports only these migration versions. Update this
  -- guard and the grants together when preparing a newer schema baseline.
  IF current_database() <> 'messenger_production' OR
      NOT EXISTS (SELECT FROM public.auth_schema_migrations WHERE version = 5 AND NOT dirty) OR
      NOT EXISTS (SELECT FROM public.history_schema_migrations WHERE version = 16 AND NOT dirty) THEN
    RAISE EXCEPTION 'unexpected database or migration version';
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('production_auth', 'production_history')
             AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin)) OR
     EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
             WHERE r.rolname IN ('production_auth', 'production_history')) THEN
    RAISE EXCEPTION 'unexpected runtime role privileges';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'production_auth') THEN
    CREATE ROLE production_auth LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'production_history') THEN
    CREATE ROLE production_history LOGIN;
  END IF;
END $$;
ALTER ROLE production_auth PASSWORD :'auth_password';
ALTER ROLE production_history PASSWORD :'history_password';
GRANT USAGE ON SCHEMA auth TO production_auth;
GRANT SELECT, INSERT ON auth.users, auth.refresh_tokens, auth.contacts, auth.user_avatars TO production_auth;
-- Auth readiness currently requires table-level UPDATE on refresh_tokens.
GRANT UPDATE ON auth.refresh_tokens TO production_auth;
GRANT UPDATE (version, content_type, content) ON auth.user_avatars TO production_auth;
GRANT DELETE ON auth.user_avatars TO production_auth;
GRANT DELETE ON auth.contacts TO production_auth;
GRANT UPDATE (origin) ON auth.contacts TO production_auth;
GRANT UPDATE (incoming_message_mode) ON auth.users TO production_auth;
GRANT SELECT ON auth.dm_policy_activation TO production_auth;
GRANT SELECT, INSERT ON auth.contact_revisions TO production_auth;
GRANT UPDATE (revision) ON auth.contact_revisions TO production_auth;
GRANT EXECUTE ON FUNCTION auth.lock_dm_contact_writer(uuid) TO production_auth;
GRANT USAGE ON SCHEMA history TO production_history;
GRANT SELECT, INSERT ON history.chats, history.chat_members, history.personal_chat_pairs,
    history.messages, history.later_entries, history.presence_deliveries TO production_history;
GRANT DELETE ON history.presence_deliveries TO production_history;
GRANT SELECT, INSERT, UPDATE, DELETE ON history.push_subscriptions, history.push_outbox TO production_history;
GRANT SELECT, INSERT, UPDATE, DELETE ON history.attachments TO production_history;
GRANT UPDATE (last_seq) ON history.chats TO production_history;
GRANT UPDATE (last_read_seq, last_delivered_seq, public_last_read_seq, public_last_delivered_seq)
    ON history.chat_members TO production_history;
-- Later locks the source message with FOR KEY SHARE. PostgreSQL requires
-- UPDATE on at least one column even though the query does not modify it.
GRANT UPDATE (id) ON history.messages TO production_history;
GRANT UPDATE (due_at, state, updated_at) ON history.later_entries TO production_history;
GRANT SELECT ON history.group_member_state, history.group_membership_periods TO production_history;
GRANT SELECT, INSERT ON history.group_invite_commands, history.group_join_commands TO production_history;
GRANT SELECT, INSERT, UPDATE (token, revision) ON history.group_links TO production_history;
GRANT SELECT ON history.message_events TO production_history;
GRANT EXECUTE ON FUNCTION history.message_frame_enabled(),
    history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea),
    history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid),
    history.close_message_frame(uuid,bytea,smallint,bigint),
    history.active_message_frame_owners(uuid),
    history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint),
    history.message_frame_pending(uuid,uuid), history.lock_message_frame_schema(),
    history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea) TO production_history;
GRANT EXECUTE ON FUNCTION history.message_edit_enabled(), history.message_edit_frame_pending(uuid,uuid),
    history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[]),
    history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean) TO production_history;
GRANT EXECUTE ON FUNCTION history.start_group_membership(uuid, uuid, text),
    history.end_group_membership(uuid, uuid, uuid) TO production_history;
COMMIT;
"""


def sql_error(stderr):
    # SQL input includes passwords. Only report an isolated SQLSTATE.
    state = re.search(r"(?:ERROR|FATAL):\s+([0-9A-Z]{5})(?:\s|$)", stderr)
    return f"SQLSTATE {state.group(1)}" if state else "no SQLSTATE available"


def main():
    if pwd.getpwuid(os.getuid()).pw_name != "messenger-production":
        raise ValueError("run as messenger-production")
    passwords = load_passwords(Path.home() / "messenger-production/secrets.env")
    socket = f"unix:///run/user/{os.getuid()}/docker.sock"
    docker = ["/opt/messenger-production-rootless/bin/docker", "--host", socket]
    environment = os.environ.copy()
    for key in ("DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"):
        environment.pop(key, None)
    result = run_checked("list production PostgreSQL containers", docker + ["ps", "--filter", "label=com.docker.compose.project=messenger-production",
        "--filter", "label=com.docker.compose.service=postgres", "--format", "{{.ID}}"],
        env=environment, text=True, capture_output=True)
    containers = result.stdout.splitlines()
    if len(containers) != 1:
        raise ValueError("expected one running production PostgreSQL container")
    try:
        result = subprocess.run(docker + ["exec", "-i", containers[0], "psql", "-q", "-v", "VERBOSITY=sqlstate", "-U", "postgres",
            "-d", "messenger_production"], input=grants(passwords), env=environment, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    except OSError as error:
        raise OperationError(f"runtime role SQL could not start ({type(error).__name__})") from None
    if result.returncode:
        raise OperationError(f"runtime role SQL failed (exit {result.returncode}; {sql_error(result.stderr)})")
    print("production runtime roles configured")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OperationError) as error:
        print(f"production role setup failed: {error}", file=sys.stderr)
        sys.exit(1)
    except (OSError, subprocess.CalledProcessError):
        print("production role setup failed: database command failed", file=sys.stderr)
        sys.exit(1)

CREATE SCHEMA staff;

CREATE TABLE staff.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  login varchar(100) NOT NULL CHECK (login ~ '^[A-Za-z0-9][A-Za-z0-9_.@+-]{2,99}$'),
  display_name varchar(200) NOT NULL CHECK (length(btrim(display_name)) > 0),
  email varchar(254),
  phone varchar(32),
  password_hash text NOT NULL CHECK (
    password_hash LIKE '$argon2id$%' AND length(password_hash) >= 50
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  auth_version bigint NOT NULL DEFAULT 1 CHECK (auth_version > 0),
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  must_change_password boolean NOT NULL DEFAULT false,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK (deleted_at IS NULL OR status = 'disabled')
);
CREATE UNIQUE INDEX staff_users_login_unique ON staff.users (lower(login));

CREATE TABLE staff.groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(64) NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{1,63}$'),
  name varchar(150) NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT '',
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff.permissions (
  code varchar(100) PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_.]{1,99}$'),
  name varchar(150) NOT NULL CHECK (length(btrim(name)) > 0),
  description text NOT NULL DEFAULT ''
);

CREATE TABLE staff.user_groups (
  user_id uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  group_id uuid NOT NULL REFERENCES staff.groups(id) ON DELETE RESTRICT,
  assigned_by uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, group_id)
);
CREATE INDEX staff_user_groups_group_idx ON staff.user_groups (group_id);

CREATE TABLE staff.group_permissions (
  group_id uuid NOT NULL REFERENCES staff.groups(id) ON DELETE RESTRICT,
  permission_code varchar(100) NOT NULL REFERENCES staff.permissions(code) ON DELETE RESTRICT,
  assigned_by uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, permission_code)
);
CREATE INDEX staff_group_permissions_permission_idx ON staff.group_permissions (permission_code);

CREATE TABLE staff.login_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  issued_by uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  auth_version bigint NOT NULL CHECK (auth_version > 0),
  label varchar(150) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  revoke_reason varchar(200),
  UNIQUE (id, user_id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at < expires_at)),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (revoked_by IS NULL OR revoked_at IS NOT NULL)
);
CREATE INDEX staff_login_links_user_idx ON staff.login_links (user_id, created_at DESC);
CREATE INDEX staff_login_links_expiry_idx ON staff.login_links (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE staff.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  auth_version bigint NOT NULL CHECK (auth_version > 0),
  login_method text NOT NULL CHECK (login_method IN ('password', 'login_link')),
  login_link_id uuid UNIQUE,
  user_agent varchar(512),
  ip_address inet,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  revoke_reason varchar(200),
  UNIQUE (id, user_id),
  FOREIGN KEY (login_link_id, user_id) REFERENCES staff.login_links(id, user_id) ON DELETE RESTRICT,
  CHECK ((login_method = 'login_link') = (login_link_id IS NOT NULL)),
  CHECK (expires_at > created_at AND expires_at <= absolute_expires_at),
  CHECK (last_seen_at >= created_at AND last_seen_at <= absolute_expires_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (revoked_by IS NULL OR revoked_at IS NOT NULL)
);
CREATE INDEX staff_sessions_user_idx ON staff.sessions (user_id, last_seen_at DESC);
CREATE INDEX staff_sessions_expiry_idx ON staff.sessions (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE staff.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  actor_session_id uuid,
  event_code varchar(100) NOT NULL CHECK (length(btrim(event_code)) > 0),
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  resource_type varchar(100),
  resource_id varchar(100),
  request_id uuid,
  ip_address inet,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  FOREIGN KEY (actor_session_id, actor_user_id) REFERENCES staff.sessions(id, user_id) ON DELETE RESTRICT,
  CHECK (actor_session_id IS NULL OR actor_user_id IS NOT NULL)
);
CREATE INDEX staff_audit_events_actor_idx ON staff.audit_events (actor_user_id, occurred_at DESC);
CREATE INDEX staff_audit_events_time_idx ON staff.audit_events (occurred_at DESC);
CREATE INDEX staff_audit_events_resource_idx ON staff.audit_events (resource_type, resource_id, occurred_at DESC);

CREATE FUNCTION staff.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_groups_touch BEFORE UPDATE ON staff.groups
  FOR EACH ROW EXECUTE FUNCTION staff.touch_updated_at();

CREATE FUNCTION staff.track_auth_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.password_hash IS DISTINCT FROM OLD.password_hash
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    NEW.auth_version := OLD.auth_version + 1;
  ELSE
    NEW.auth_version := OLD.auth_version;
  END IF;
  IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    NEW.password_changed_at := clock_timestamp();
  ELSE
    NEW.password_changed_at := OLD.password_changed_at;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_users_auth_change BEFORE UPDATE ON staff.users
  FOR EACH ROW EXECUTE FUNCTION staff.track_auth_change();

CREATE FUNCTION staff.revoke_credentials_on_auth_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.auth_version <> OLD.auth_version THEN
    UPDATE staff.sessions
      SET revoked_at = clock_timestamp(), revoke_reason = 'account_security_changed'
      WHERE user_id = NEW.id AND revoked_at IS NULL;
    UPDATE staff.login_links
      SET revoked_at = clock_timestamp(), revoke_reason = 'account_security_changed'
      WHERE user_id = NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_users_revoke_credentials AFTER UPDATE ON staff.users
  FOR EACH ROW EXECUTE FUNCTION staff.revoke_credentials_on_auth_change();

CREATE FUNCTION staff.reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Audit events are append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER staff_audit_no_update_delete BEFORE UPDATE OR DELETE ON staff.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION staff.reject_audit_mutation();
CREATE TRIGGER staff_audit_no_truncate BEFORE TRUNCATE ON staff.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION staff.reject_audit_mutation();

-- CI only: the two tables this service touches, as qpanel-db-setup's migrations make them.
--
-- `admin` is read (its email, by id) and never written; `audit_event` is written (one INSERT per detected refresh-token reuse) and
-- never read, except by the tests. Everything else in the schema is another service's. The columns, types, constraints and the
-- append-only privileges below are copied from migrations 20261127000200-create-admin and 20261127000400-create-audit-event, and
-- `test/integration/auditSchema.test.mts` asserts what this service relies on. The `admin_set_updated_at` trigger is left out: this
-- service never updates the row.
--
-- Run as the migrator, after ci/bootstrap.sql:
--   psql -U qpanel_test_migrator -d qpanel_test -v ON_ERROR_STOP=1 -f - < ci/schema.sql

\set ON_ERROR_STOP on

CREATE TABLE qpanel.admin (
  id smallint PRIMARY KEY DEFAULT 1,
  email qpanel.citext NOT NULL,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_singleton CHECK (id = 1),
  CONSTRAINT admin_email_unique UNIQUE (email)
);

CREATE TABLE qpanel.audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  entity_type text,
  entity_id text,
  ip inet,
  user_agent text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

DO $$
DECLARE
  app_role text;
BEGIN
  IF current_user !~ '^qpanel_(dev|test|staging|prod)_migrator$' THEN
    RAISE EXCEPTION 'this script must run as qpanel_<env>_migrator, not as %', current_user;
  END IF;
  app_role := regexp_replace(current_user, '_migrator$', '_app');
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE qpanel.audit_event FROM %I', app_role);
END
$$;

-- CI only: the PostgreSQL side of a throwaway job, made by hand.
--
-- The runner has no access to the private qpanel-db-setup repository, so it cannot run that repository's `sql/bootstrap.sql` and
-- its migrations. This file and `ci/schema.sql` rebuild, in a container that lives for one job, exactly what this service touches:
-- the test environment's two roles and database, the `qpanel` schema with `citext` in it, and the default privileges that hand the
-- app role the tables the migrator creates. `test/integration/auditSchema.test.mts` asserts the result, and runs on the
-- workstation against the real migrated database too: a drift between the two shows up there first.
--
-- Run as the superuser of the container:
--   psql -U postgres -v ON_ERROR_STOP=1 -v migrator_password=... -v app_password=... -f - < ci/bootstrap.sql
-- Keep it in step by hand with qpanel-db-setup's sql/bootstrap.sql (env=test).

\set ON_ERROR_STOP on
SET password_encryption = 'scram-sha-256';

CREATE ROLE qpanel_test_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5
  PASSWORD :'migrator_password';
CREATE ROLE qpanel_test_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40
  PASSWORD :'app_password';

ALTER ROLE qpanel_test_migrator SET search_path = qpanel;
ALTER ROLE qpanel_test_migrator SET timezone = 'UTC';
ALTER ROLE qpanel_test_migrator SET lock_timeout = '10s';

ALTER ROLE qpanel_test_app SET search_path = qpanel;
ALTER ROLE qpanel_test_app SET timezone = 'UTC';
ALTER ROLE qpanel_test_app SET statement_timeout = '15s';
ALTER ROLE qpanel_test_app SET idle_in_transaction_session_timeout = '60s';

CREATE DATABASE qpanel_test OWNER qpanel_test_migrator ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE qpanel_test FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE qpanel_test TO qpanel_test_app;

\connect qpanel_test
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA qpanel AUTHORIZATION qpanel_test_migrator;
REVOKE ALL ON SCHEMA qpanel FROM PUBLIC;
GRANT USAGE ON SCHEMA qpanel TO qpanel_test_app;
CREATE EXTENSION citext WITH SCHEMA qpanel;

ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_test_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_test_migrator IN SCHEMA qpanel
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qpanel_test_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_test_migrator IN SCHEMA qpanel
  GRANT USAGE, SELECT ON SEQUENCES TO qpanel_test_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_test_migrator IN SCHEMA qpanel
  GRANT EXECUTE ON FUNCTIONS TO qpanel_test_app;

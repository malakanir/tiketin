-- One database per service (ADR-0002). No cross-database grants.

CREATE DATABASE catalog;
CREATE DATABASE inventory;
CREATE DATABASE payments;

-- Each service connects as its own role. The default superuser is for
-- migrations and local admin only; application code must never use it.
DO $$
DECLARE
    svc text;
BEGIN
    FOREACH svc IN ARRAY ARRAY['catalog', 'inventory', 'payments'] LOOP
        EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', svc || '_app', svc || '_app');
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', svc, svc || '_app');
        EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', svc);
    END LOOP;
END $$;

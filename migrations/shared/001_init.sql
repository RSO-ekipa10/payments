-- The shared schema: what belongs to no single tenant. Deposits and withdrawals live in one schema per tenant
-- (migrations/tenant). Ids are UUIDv7 and times come from the service; the constraints are the last guard (DM-10), and
-- foreign keys stay inside this database (DM-02). The runner itself makes shared.schema_migrations before this file
-- runs, and every tenant schema gets one of its own.

CREATE SCHEMA IF NOT EXISTS shared;

-- The tenants with a schema. The row is written in the transaction that creates and migrates the schema (the
-- TenantCreated inbox), so a listed tenant always has its schema, and the start applies every tenant file to every
-- listed schema: the schemas cannot drift apart.
CREATE TABLE shared.tenant_registry (
    tenant_id   uuid        PRIMARY KEY,
    schema_name text        NOT NULL CONSTRAINT tenant_registry_schema_format CHECK (schema_name ~ '^tenant_[0-9a-f]{32}$'),
    created_at  timestamptz NOT NULL,
    CONSTRAINT tenant_registry_schema_key UNIQUE (schema_name),
    -- Nothing but the id decides the name.
    CONSTRAINT tenant_registry_schema_matches_id CHECK (schema_name = 'tenant_' || replace(tenant_id::text, '-', ''))
);

-- Transactional outbox (REL-01): written with the change it reports, published by the relay.
CREATE TABLE shared.outbox (
    id           uuid        PRIMARY KEY,
    aggregate_id text        NOT NULL,
    -- chance.payments.<Event>.<tenantId>
    subject      text        NOT NULL,
    type         text        NOT NULL,
    -- The whole CloudEvent.
    payload      jsonb       NOT NULL,
    created_at   timestamptz NOT NULL,
    published_at timestamptz,
    attempts     integer     NOT NULL DEFAULT 0,
    last_error   text
);

CREATE INDEX outbox_unpublished_idx ON shared.outbox (created_at) WHERE published_at IS NULL;

-- Consumed events (ADR-053): the id goes in with the change the event caused, so a redelivery changes nothing. Keyed by
-- consumer too: one consumer per kind of event, and ids are unique only within a kind.
CREATE TABLE shared.inbox (
    consumer     text        NOT NULL CONSTRAINT inbox_consumer_length CHECK (char_length(consumer) BETWEEN 1 AND 100),
    event_id     text        NOT NULL CONSTRAINT inbox_event_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255),
    event_type   text        NOT NULL,
    processed_at timestamptz NOT NULL,
    PRIMARY KEY (consumer, event_id)
);

CREATE INDEX inbox_processed_idx ON shared.inbox (processed_at);

-- The payment provider's webhooks that were handled. It delivers at least once, so the id goes in with the change.
CREATE TABLE shared.provider_events (
    event_id    text        PRIMARY KEY CONSTRAINT provider_events_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255),
    event_type  text        NOT NULL,
    -- The checkout session or payout it is about.
    object_id   text        NOT NULL,
    received_at timestamptz NOT NULL
);

CREATE INDEX provider_events_received_idx ON shared.provider_events (received_at);

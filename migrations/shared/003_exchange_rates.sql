-- The last exchange rates of the euro, for the wallet to show an amount in other currencies too. One row, since only the
-- newest count; no deposit or withdrawal refers to it. The Pods share it, so one answer of the source serves them all and a
-- new Pod does not ask again. An earlier version, which an update runs beside this one, does not look here.
CREATE TABLE shared.exchange_rates (
    base         text        PRIMARY KEY CONSTRAINT exchange_rates_base CHECK (base = 'EUR'),
    -- {"USD": 1.17, ...}: how much one euro buys.
    rates        jsonb       NOT NULL CONSTRAINT exchange_rates_object CHECK (jsonb_typeof(rates) = 'object'),
    published_at timestamptz NOT NULL,
    next_at      timestamptz NOT NULL
);

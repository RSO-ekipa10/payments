-- The hourly purge looks for rows published before a day in the past. Without an index it reads the whole table, which
-- holds 30 days of events, and past the statement timeout it would never get through again.
CREATE INDEX outbox_published_idx ON shared.outbox (published_at) WHERE published_at IS NOT NULL;

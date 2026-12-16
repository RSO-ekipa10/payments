-- The correlation id of the request that made the row. The event that ends a deposit or withdrawal carries it, so the
-- request, trading's debit and that event share one id whatever ended it (a webhook, a job). Null on rows made before
-- this file: their events take the id of whatever ended them. A nullable column without a default rewrites no table.

ALTER TABLE deposits ADD COLUMN correlation_id text CONSTRAINT deposits_correlation_id_length CHECK (char_length(correlation_id) BETWEEN 1 AND 128);

ALTER TABLE withdrawals ADD COLUMN correlation_id text CONSTRAINT withdrawals_correlation_id_length CHECK (char_length(correlation_id) BETWEEN 1 AND 128);

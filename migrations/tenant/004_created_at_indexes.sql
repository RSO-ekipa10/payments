-- For the limits per day: every new deposit and withdrawal counts those of the last 24 hours.
CREATE INDEX deposits_created_idx ON deposits (created_at);

CREATE INDEX withdrawals_created_idx ON withdrawals (created_at);

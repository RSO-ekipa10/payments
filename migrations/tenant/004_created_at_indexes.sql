-- For the limits per hour: every new deposit and withdrawal counts those of the last hour.
CREATE INDEX deposits_created_idx ON deposits (created_at);

CREATE INDEX withdrawals_created_idx ON withdrawals (created_at);

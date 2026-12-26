-- The trace of the request that made the row (the W3C header, "00-<trace id>-<span id>-<flags>"): the jobs that finish a
-- deposit or withdrawal long after the answer do it in that trace.
--
-- Null on rows made before this file, by an earlier version while an update runs both, and by a request without a trace:
-- they are finished without one. No check on the form, since a trace must never fail a deposit or withdrawal.

ALTER TABLE deposits ADD COLUMN traceparent text;

ALTER TABLE withdrawals ADD COLUMN traceparent text;

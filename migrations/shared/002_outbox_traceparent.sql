-- The trace in which the event was written (the W3C header, "00-<trace id>-<span id>-<flags>"): the relay publishes the
-- event as part of it and hands it on to the consumers in the header of the message.
--
-- Null for a row from before this file, for one that an earlier version writes while an update runs both, and for work
-- without a trace: those are published without it. No check on the form, since a trace must never fail a change.
ALTER TABLE shared.outbox ADD COLUMN traceparent text;

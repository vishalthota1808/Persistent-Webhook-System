-- Migration 011 created idx_deliveries_in_flight_locked_until with the same
-- definition as idx_deliveries_inflight_locked_until from migration 008.
-- Keep the 008 index and drop the duplicate.
DROP INDEX IF EXISTS idx_deliveries_in_flight_locked_until;

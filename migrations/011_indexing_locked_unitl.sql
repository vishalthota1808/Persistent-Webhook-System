CREATE INDEX idx_deliveries_in_flight_locked_until
ON deliveries (locked_until)
WHERE status = 'in_flight';
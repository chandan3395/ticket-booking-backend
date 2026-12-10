export const up = (pgm) => pgm.sql(`
  CREATE TABLE mock_provider_orders (
    id varchar(100) PRIMARY KEY, request_key varchar(255) NOT NULL UNIQUE,
    amount integer NOT NULL CHECK(amount > 0), currency varchar(3) NOT NULL CHECK(currency='INR'),
    run_id uuid REFERENCES simulation_runs(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE TABLE mock_provider_events (
    id varchar(255) PRIMARY KEY, order_id varchar(100) NOT NULL REFERENCES mock_provider_orders(id),
    outcome varchar(10) NOT NULL CHECK(outcome IN ('SUCCESS','FAILURE')),
    raw_body bytea NOT NULL, signature varchar(64) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(order_id,outcome)
  );
  ALTER TABLE payment_webhook_events ADD COLUMN payload_hash varchar(64);
  ALTER TABLE payment_webhook_events ADD COLUMN payment_id integer;
  CREATE TABLE payment_recovery_attempts (
    id bigserial PRIMARY KEY, payment_id integer NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
    outcome text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX payment_recovery_attempts_payment_idx ON payment_recovery_attempts(payment_id, id);
  -- Historical orders preserve identity; this is a local mock ledger, never a gateway import.
  INSERT INTO mock_provider_orders(id,request_key,amount,currency,run_id)
    SELECT p.provider_order_id, 'payment:' || p.id, p.amount_paise, p.currency, e.simulation_run_id
    FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
    JOIN events e ON e.id=s.event_id WHERE p.provider='mock' AND p.provider_order_id IS NOT NULL;
  CREATE FUNCTION immutable_mock_record() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'Mock provider evidence is immutable' USING ERRCODE='23514'; END $$;
  CREATE TRIGGER immutable_mock_order BEFORE UPDATE ON mock_provider_orders FOR EACH ROW EXECUTE FUNCTION immutable_mock_record();
  CREATE TRIGGER immutable_mock_event BEFORE UPDATE ON mock_provider_events FOR EACH ROW EXECUTE FUNCTION immutable_mock_record();
`);

export const down = (pgm) => pgm.sql(`
  DO $$ BEGIN IF EXISTS (SELECT 1 FROM mock_provider_events) THEN
    RAISE EXCEPTION 'Provider evidence must be explicitly archived before downgrade'; END IF; END $$;
  DROP TABLE payment_recovery_attempts, mock_provider_events, mock_provider_orders;
  DROP FUNCTION immutable_mock_record();
  ALTER TABLE payment_webhook_events DROP COLUMN payload_hash, DROP COLUMN payment_id;
`);

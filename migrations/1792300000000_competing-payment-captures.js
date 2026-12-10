export const up = (pgm) => pgm.sql(`
  -- Creating these first audits existing rows and fails the whole migration on conflicts.
  CREATE UNIQUE INDEX bookings_one_confirmed_per_seat ON bookings(seat_id) WHERE status='CONFIRMED';
  CREATE UNIQUE INDEX payments_one_pending_attempt ON payments(booking_id) WHERE status IN ('INITIATING','PENDING');
  CREATE UNIQUE INDEX payments_one_success ON payments(booking_id) WHERE status='SUCCEEDED';
  ALTER TABLE payments ADD CONSTRAINT payments_booking_id_pair UNIQUE(booking_id,id);
  CREATE TABLE booking_payment_guards (
    booking_id integer PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
    selected_payment_id integer NOT NULL,
    fulfilled_payment_id integer,
    FOREIGN KEY(booking_id,selected_payment_id) REFERENCES payments(booking_id,id) ON DELETE CASCADE,
    FOREIGN KEY(booking_id,fulfilled_payment_id) REFERENCES payments(booking_id,id) ON DELETE CASCADE
  );
  INSERT INTO booking_payment_guards(booking_id,selected_payment_id,fulfilled_payment_id)
    SELECT DISTINCT ON (booking_id) booking_id,id,CASE WHEN status='SUCCEEDED' THEN id END
    FROM payments ORDER BY booking_id,
      (status IN ('INITIATING','PENDING','SUCCEEDED','REFUND_REQUIRED')) DESC,id DESC;
  CREATE TABLE payment_captures (
    provider_payment_id varchar(100) PRIMARY KEY,
    payment_id integer NOT NULL UNIQUE REFERENCES payments(id) ON DELETE CASCADE,
    amount_paise integer NOT NULL CHECK(amount_paise>0), currency varchar(3) NOT NULL CHECK(currency='INR'),
    disposition varchar(24) NOT NULL CHECK(disposition IN ('APPLIED','REFUND_REQUIRED','REFUNDED')),
    reason text, event_id varchar(255), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  INSERT INTO payment_captures(provider_payment_id,payment_id,amount_paise,currency,disposition,reason)
    SELECT provider_payment_id,id,amount_paise,currency,
      CASE WHEN status='SUCCEEDED' THEN 'APPLIED' ELSE status END,failure_reason
    FROM payments WHERE status IN ('SUCCEEDED','REFUND_REQUIRED','REFUNDED') AND provider_payment_id IS NOT NULL;
  CREATE FUNCTION select_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE previous_status text; fulfilled integer;
  BEGIN
    SELECT p.status,g.fulfilled_payment_id INTO previous_status,fulfilled
      FROM booking_payment_guards g JOIN payments p ON p.id=g.selected_payment_id
      WHERE g.booking_id=NEW.booking_id FOR UPDATE OF g;
    IF FOUND AND (fulfilled IS NOT NULL OR previous_status <> 'FAILED') THEN
      RAISE EXCEPTION 'A selected payment is unresolved or captured' USING ERRCODE='23505';
    END IF;
    INSERT INTO booking_payment_guards(booking_id,selected_payment_id)
      VALUES(NEW.booking_id,NEW.id) ON CONFLICT(booking_id)
      DO UPDATE SET selected_payment_id=EXCLUDED.selected_payment_id;
    RETURN NEW;
  END $$;
  CREATE TRIGGER select_payment_attempt AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION select_payment_attempt();
  DROP INDEX payments_one_active_attempt_per_booking;
`);

export const down = (pgm) => pgm.sql(`
  -- Refuses downgrade if legitimate competing captures no longer fit the old model.
  CREATE UNIQUE INDEX payments_one_active_attempt_per_booking ON payments(booking_id)
    WHERE status IN ('INITIATING','PENDING','SUCCEEDED','REFUND_REQUIRED');
  DROP TRIGGER select_payment_attempt ON payments; DROP FUNCTION select_payment_attempt();
  DROP TABLE payment_captures, booking_payment_guards;
  ALTER TABLE payments DROP CONSTRAINT payments_booking_id_pair;
  DROP INDEX payments_one_pending_attempt, payments_one_success, bookings_one_confirmed_per_seat;
`);

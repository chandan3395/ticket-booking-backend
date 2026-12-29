export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE simulation_scenarios (
      id uuid PRIMARY KEY, name varchar(200) NOT NULL CHECK (length(trim(name)) > 0),
      config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE simulation_runs (
      id uuid PRIMARY KEY, scenario_id uuid NOT NULL REFERENCES simulation_scenarios(id),
      config_snapshot jsonb NOT NULL CHECK (jsonb_typeof(config_snapshot) = 'object'),
      token_hash text NOT NULL, status varchar(24) NOT NULL DEFAULT 'CREATED'
        CHECK (status IN ('CREATED','PREPARING','RUNNING','STOPPING','STOPPED','INTERRUPTED','FAILED','COMPLETED')),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), started_at timestamptz,
      stop_requested_at timestamptz, finished_at timestamptz, finish_reason text,
      CHECK ((status IN ('STOPPED','FAILED','COMPLETED','INTERRUPTED')) = (finished_at IS NOT NULL))
    );
    CREATE UNIQUE INDEX simulation_one_active_run ON simulation_runs ((true))
      WHERE status IN ('PREPARING','RUNNING','STOPPING');
    CREATE INDEX simulation_runs_created_idx ON simulation_runs(created_at, id);
    ALTER TABLE events ADD COLUMN simulation_run_id uuid REFERENCES simulation_runs(id);
    CREATE UNIQUE INDEX events_one_fixture_per_run ON events(simulation_run_id) WHERE simulation_run_id IS NOT NULL;
    CREATE TABLE domain_event_outbox (
      id bigserial PRIMARY KEY, run_id uuid REFERENCES simulation_runs(id),
      entity_type text NOT NULL, entity_id text NOT NULL, operation text NOT NULL,
      old_status text, new_status text, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX domain_event_outbox_run_idx ON domain_event_outbox(run_id, id);

    CREATE FUNCTION simulation_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_database() NOT IN ('ticket_booking_simulation','ticket_booking_test') THEN
        RAISE EXCEPTION 'Simulation records require isolated database' USING ERRCODE = '23514';
      END IF;
      IF TG_TABLE_NAME = 'simulation_scenarios' AND TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'Scenarios are immutable; create a new scenario' USING ERRCODE = '23514';
      END IF;
      IF TG_TABLE_NAME = 'simulation_runs' THEN
        IF TG_OP = 'INSERT' THEN
          IF NEW.status <> 'CREATED' OR NEW.config_snapshot IS DISTINCT FROM
            (SELECT config FROM simulation_scenarios WHERE id = NEW.scenario_id) THEN
            RAISE EXCEPTION 'Invalid initial run snapshot/status' USING ERRCODE = '23514';
          END IF;
        ELSE
          IF NEW.scenario_id <> OLD.scenario_id OR NEW.config_snapshot <> OLD.config_snapshot
            OR NEW.token_hash <> OLD.token_hash THEN
            RAISE EXCEPTION 'Run identity and snapshot are immutable' USING ERRCODE = '23514';
          END IF;
          IF NEW.status <> OLD.status AND NOT (
            (OLD.status = 'CREATED' AND NEW.status IN ('PREPARING','STOPPED')) OR
            (OLD.status IN ('PREPARING','RUNNING') AND NEW.status IN ('STOPPING','INTERRUPTED','FAILED')) OR
            (OLD.status = 'PREPARING' AND NEW.status = 'RUNNING') OR
            (OLD.status = 'STOPPING' AND NEW.status IN ('STOPPED','INTERRUPTED','FAILED'))
          ) THEN RAISE EXCEPTION 'Invalid run transition' USING ERRCODE = '23514'; END IF;
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER simulation_scenario_guard BEFORE INSERT OR UPDATE ON simulation_scenarios
      FOR EACH ROW EXECUTE FUNCTION simulation_record_guard();
    CREATE TRIGGER simulation_run_guard BEFORE INSERT OR UPDATE ON simulation_runs
      FOR EACH ROW EXECUTE FUNCTION simulation_record_guard();

    CREATE FUNCTION application_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE run uuid; run_status text;
    BEGIN
      IF TG_TABLE_NAME = 'events' THEN
        run := NEW.simulation_run_id;
        IF TG_OP = 'UPDATE' AND NEW.simulation_run_id IS DISTINCT FROM OLD.simulation_run_id THEN
          RAISE EXCEPTION 'Run ownership is immutable' USING ERRCODE = '23514';
        END IF;
        IF current_database() = 'ticket_booking_simulation' AND run IS NULL THEN
          RAISE EXCEPTION 'Simulation fixture requires run ownership' USING ERRCODE = '23514';
        END IF;
      ELSIF TG_TABLE_NAME = 'seats' THEN
        IF TG_OP = 'UPDATE' AND NEW.event_id <> OLD.event_id THEN
          RAISE EXCEPTION 'Seat ownership is immutable' USING ERRCODE = '23514'; END IF;
        SELECT simulation_run_id INTO run FROM events WHERE id = NEW.event_id;
      ELSIF TG_TABLE_NAME = 'bookings' THEN
        IF TG_OP = 'UPDATE' AND NEW.seat_id <> OLD.seat_id THEN
          RAISE EXCEPTION 'Booking ownership is immutable' USING ERRCODE = '23514'; END IF;
        SELECT e.simulation_run_id INTO run FROM seats s JOIN events e ON e.id=s.event_id WHERE s.id=NEW.seat_id;
      ELSE
        IF TG_OP = 'UPDATE' AND NEW.booking_id <> OLD.booking_id THEN
          RAISE EXCEPTION 'Payment ownership is immutable' USING ERRCODE = '23514'; END IF;
        SELECT e.simulation_run_id INTO run FROM bookings b JOIN seats s ON s.id=b.seat_id
          JOIN events e ON e.id=s.event_id WHERE b.id=NEW.booking_id;
      END IF;
      IF run IS NOT NULL THEN
        IF current_database() NOT IN ('ticket_booking_simulation','ticket_booking_test') THEN
          RAISE EXCEPTION 'Simulation entity in wrong database' USING ERRCODE = '23514'; END IF;
        SELECT status INTO run_status FROM simulation_runs WHERE id=run FOR SHARE;
        IF run_status NOT IN ('PREPARING','RUNNING','STOPPING') OR
          (TG_OP='INSERT' AND run_status='STOPPING') THEN
          RAISE EXCEPTION 'Run does not admit this mutation' USING ERRCODE = '23514'; END IF;
      END IF;
      RETURN NEW;
    END $$;

    CREATE FUNCTION record_domain_transition() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE run uuid; previous text; following text;
    BEGIN
      IF TG_TABLE_NAME='events' THEN run := NEW.simulation_run_id;
      ELSIF TG_TABLE_NAME='seats' THEN
        SELECT simulation_run_id INTO run FROM events WHERE id=NEW.event_id;
      ELSIF TG_TABLE_NAME='bookings' THEN
        SELECT e.simulation_run_id INTO run FROM seats s JOIN events e ON e.id=s.event_id WHERE s.id=NEW.seat_id;
      ELSE
        SELECT e.simulation_run_id INTO run FROM bookings b JOIN seats s ON s.id=b.seat_id
          JOIN events e ON e.id=s.event_id WHERE b.id=NEW.booking_id;
      END IF;
      previous := CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD)->>'status' ELSE NULL END;
      following := to_jsonb(NEW)->>'status';
      IF TG_OP='INSERT' OR previous IS DISTINCT FROM following THEN
        INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,old_status,new_status)
          VALUES(run,TG_TABLE_NAME,NEW.id::text,TG_OP,previous,following);
      END IF;
      RETURN NEW;
    END $$;
  `);
  for (const table of ["events", "seats", "bookings", "payments"]) {
    pgm.sql(`CREATE TRIGGER application_run_guard BEFORE INSERT OR UPDATE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION application_run_guard();
      CREATE TRIGGER record_domain_transition AFTER INSERT OR UPDATE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION record_domain_transition();`);
  }
};

export const down = (pgm) => {
  // Refuse destructive downgrade while evidence or scoped application data exists.
  pgm.sql(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM simulation_runs) THEN
    RAISE EXCEPTION 'Remove simulation runs through an explicit data-retention plan before downgrade';
    END IF; END $$;`);
  for (const table of ["events", "seats", "bookings", "payments"]) {
    pgm.sql(`DROP TRIGGER record_domain_transition ON ${table}; DROP TRIGGER application_run_guard ON ${table};`);
  }
  pgm.sql(`DROP FUNCTION record_domain_transition(); DROP FUNCTION application_run_guard();
    DROP TABLE domain_event_outbox; ALTER TABLE events DROP COLUMN simulation_run_id;
    DROP TABLE simulation_runs, simulation_scenarios; DROP FUNCTION simulation_record_guard();`);
};

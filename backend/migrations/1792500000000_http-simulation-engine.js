export const up = (pgm) => pgm.sql(`
  ALTER TABLE simulation_runs ADD COLUMN execution_config jsonb,
    ADD COLUMN engine_started_at timestamptz, ADD COLUMN engine_finished_at timestamptz,
    ADD COLUMN total_users integer NOT NULL DEFAULT 0 CHECK(total_users>=0),
    ADD COLUMN finished_users integer NOT NULL DEFAULT 0 CHECK(finished_users>=0),
    ADD COLUMN dispatched_requests integer NOT NULL DEFAULT 0 CHECK(dispatched_requests>=0),
    ADD COLUMN completed_requests integer NOT NULL DEFAULT 0 CHECK(completed_requests>=0),
    ADD COLUMN peak_concurrency integer NOT NULL DEFAULT 0 CHECK(peak_concurrency>=0),
    ADD COLUMN execution_summary jsonb;
  CREATE TABLE simulation_users (
    id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES simulation_runs(id) ON DELETE CASCADE,
    ordinal integer NOT NULL CHECK(ordinal>=0), scheduled_offset_ms integer NOT NULL CHECK(scheduled_offset_ms>=0),
    status text NOT NULL DEFAULT 'SCHEDULED' CHECK(status IN ('SCHEDULED','RUNNING','COMPLETED','FAILED','STOPPED','INTERRUPTED')),
    started_at timestamptz, finished_at timestamptz, final_result text, failure_reason text,
    selected_seat_id integer, booking_id integer, payment_id integer,
    results jsonb NOT NULL DEFAULT '[]', UNIQUE(run_id,ordinal), UNIQUE(run_id,id)
  );
  CREATE TABLE simulation_request_attempts (
    id bigserial PRIMARY KEY, run_id uuid NOT NULL REFERENCES simulation_runs(id) ON DELETE CASCADE,
    user_id uuid, sequence integer NOT NULL CHECK(sequence>0), journey integer, retry_count integer NOT NULL DEFAULT 0 CHECK(retry_count>=0),
    method text NOT NULL CHECK(method IN ('GET','POST')), endpoint text NOT NULL,
    status text NOT NULL DEFAULT 'RESERVED' CHECK(status IN ('RESERVED','DISPATCHED','COMPLETED','INTERRUPTED')),
    dispatched_at timestamptz, completed_at timestamptz, http_status integer,
    response_summary jsonb, failure_reason text, selected_seat_id integer, booking_id integer, payment_id integer,
    FOREIGN KEY(run_id,user_id) REFERENCES simulation_users(run_id,id) ON DELETE CASCADE,
    UNIQUE(user_id,sequence), CHECK(http_status IS NULL OR http_status BETWEEN 100 AND 599)
  );
  CREATE INDEX simulation_requests_run_idx ON simulation_request_attempts(run_id,id);
  ALTER TABLE domain_event_outbox ADD COLUMN source text NOT NULL DEFAULT 'application',
    ADD COLUMN event_type text, ADD COLUMN user_id uuid, ADD COLUMN request_attempt_id bigint,
    ADD COLUMN payload jsonb;
  CREATE INDEX simulation_events_type_idx ON domain_event_outbox(run_id,event_type,id);

  CREATE OR REPLACE FUNCTION simulation_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF current_database() NOT IN ('ticket_booking_simulation','ticket_booking_test') THEN
      RAISE EXCEPTION 'Simulation records require isolated database' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='simulation_scenarios' AND TG_OP='UPDATE' THEN
      RAISE EXCEPTION 'Scenarios are immutable; create a new scenario' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='simulation_runs' THEN
      IF TG_OP='INSERT' THEN
        IF NEW.status <> 'CREATED' OR NEW.config_snapshot IS DISTINCT FROM
          (SELECT config FROM simulation_scenarios WHERE id=NEW.scenario_id) THEN
          RAISE EXCEPTION 'Invalid initial run snapshot/status' USING ERRCODE='23514'; END IF;
      ELSE
        IF NEW.scenario_id <> OLD.scenario_id OR NEW.config_snapshot <> OLD.config_snapshot OR NEW.token_hash <> OLD.token_hash THEN
          RAISE EXCEPTION 'Run identity and snapshot are immutable' USING ERRCODE='23514'; END IF;
        IF OLD.execution_config IS NOT NULL AND NEW.execution_config IS DISTINCT FROM OLD.execution_config THEN
          RAISE EXCEPTION 'Execution configuration is immutable' USING ERRCODE='23514'; END IF;
        IF NEW.status <> OLD.status AND NOT (
          (OLD.status='CREATED' AND NEW.status IN ('PREPARING','STOPPED')) OR
          (OLD.status IN ('PREPARING','RUNNING') AND NEW.status IN ('STOPPING','INTERRUPTED','FAILED')) OR
          (OLD.status='PREPARING' AND NEW.status='RUNNING') OR
          (OLD.status='RUNNING' AND NEW.status='COMPLETED' AND NEW.engine_finished_at IS NOT NULL) OR
          (OLD.status='STOPPING' AND NEW.status IN ('STOPPED','INTERRUPTED','FAILED')) OR
          (OLD.status='INTERRUPTED' AND NEW.status='STOPPING')
        ) THEN RAISE EXCEPTION 'Invalid run transition' USING ERRCODE='23514'; END IF;
      END IF;
    END IF;
    RETURN NEW;
  END $$;
`);
export const down = () => {
  throw new Error("Engine traces are evidence: archive them and provide an explicit downgrade migration");
};

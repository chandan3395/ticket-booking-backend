export const up = (pgm) => pgm.sql(`
  -- Preserve normal lifecycle validation and permit explicit interrupted-run recovery.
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
        IF NEW.status <> OLD.status AND NOT (
          (OLD.status='CREATED' AND NEW.status IN ('PREPARING','STOPPED')) OR
          (OLD.status IN ('PREPARING','RUNNING') AND NEW.status IN ('STOPPING','INTERRUPTED','FAILED')) OR
          (OLD.status='PREPARING' AND NEW.status='RUNNING') OR
          (OLD.status='STOPPING' AND NEW.status IN ('STOPPED','INTERRUPTED','FAILED')) OR
          (OLD.status='INTERRUPTED' AND NEW.status='STOPPING')
        ) THEN RAISE EXCEPTION 'Invalid run transition' USING ERRCODE='23514'; END IF;
      END IF;
    END IF;
    RETURN NEW;
  END $$;
`);
// Evidence-preserving downgrade: keep the safe recovery transition. Removing it
// would strand interrupted runs; the preceding migration owns function removal.
export const down = () => {};

export const up=pgm=>pgm.sql(`
  ALTER TABLE domain_event_outbox ADD COLUMN stream_position bigint;
  ALTER TABLE domain_event_outbox ADD CONSTRAINT positive_stream_position CHECK(stream_position IS NULL OR stream_position>0);
  CREATE UNIQUE INDEX outbox_stream_position_idx ON domain_event_outbox(run_id,stream_position) WHERE stream_position IS NOT NULL;
  CREATE INDEX outbox_unpublished_idx ON domain_event_outbox(run_id,id) WHERE stream_position IS NULL;
  CREATE TABLE simulation_event_publication (
    run_id uuid PRIMARY KEY REFERENCES simulation_runs(id) ON DELETE CASCADE,
    last_position bigint NOT NULL DEFAULT 0 CHECK(last_position>=0)
  );
  CREATE FUNCTION guard_stream_position() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF OLD.stream_position IS NOT NULL AND (NEW.stream_position IS DISTINCT FROM OLD.stream_position OR NEW.run_id IS DISTINCT FROM OLD.run_id) THEN
      RAISE EXCEPTION 'Published event identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER guard_stream_position BEFORE UPDATE ON domain_event_outbox FOR EACH ROW EXECUTE FUNCTION guard_stream_position();

  CREATE FUNCTION record_verification_events() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE finding jsonb;
  BEGIN
    INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,source,event_type,payload)
      VALUES(NEW.run_id,'simulation_verification',NEW.id::text,'INSERT','verification','VERIFICATION_COMPLETED',
        jsonb_build_object('verification_id',NEW.id,'outcome',NEW.summary->>'overall_outcome',
          'correctness',NEW.summary->'correctness'->>'status','check_totals',NEW.summary->'correctness_check_totals'));
    FOR finding IN SELECT value FROM jsonb_array_elements(NEW.checks) WHERE value->>'status' IN ('FAIL','WARNING') LOOP
      INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,source,event_type,payload)
        VALUES(NEW.run_id,'simulation_verification',NEW.id::text,'OBSERVED','verification','VERIFICATION_FINDING',
          jsonb_build_object('verification_id',NEW.id,'check_id',finding->>'check_id','status',finding->>'status'));
    END LOOP;
    RETURN NEW;
  END $$;
  CREATE TRIGGER record_verification_events AFTER INSERT ON simulation_verifications
    FOR EACH ROW EXECUTE FUNCTION record_verification_events();
`);
export const down=()=>{throw new Error('Durable stream cursors require an explicit archival/compatibility migration');};

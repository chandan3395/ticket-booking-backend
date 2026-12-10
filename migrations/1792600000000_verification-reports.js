export const up = pgm => pgm.sql(`
  CREATE TABLE simulation_verifications (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES simulation_runs(id),
    verifier_version integer NOT NULL CHECK(verifier_version>0),
    snapshot_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
    checks jsonb NOT NULL CHECK(jsonb_typeof(checks)='array'),
    evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object')
  );
  CREATE INDEX simulation_verifications_run_idx ON simulation_verifications(run_id,created_at,id);
  CREATE FUNCTION immutable_verification_report() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'Verification evidence is immutable' USING ERRCODE='23514';
  END $$;
  CREATE TRIGGER immutable_verification_report BEFORE UPDATE OR DELETE ON simulation_verifications
    FOR EACH ROW EXECUTE FUNCTION immutable_verification_report();
`);
export const down = () => { throw new Error('Archive verification evidence through an explicit retention migration'); };

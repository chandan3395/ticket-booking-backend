export const up=pgm=>pgm.sql(`
  CREATE TABLE simulation_reports (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    run_ids uuid[] NOT NULL CHECK(cardinality(run_ids) BETWEEN 1 AND 5),
    document jsonb NOT NULL CHECK(jsonb_typeof(document)='object' AND octet_length(document::text)<=1048576)
  );
  CREATE INDEX simulation_reports_runs_idx ON simulation_reports USING gin(run_ids);
  CREATE TRIGGER immutable_export_report BEFORE UPDATE OR DELETE ON simulation_reports
    FOR EACH ROW EXECUTE FUNCTION immutable_verification_report();
`);
export const down=()=>{throw new Error('Archive exported evidence through an explicit retention migration');};

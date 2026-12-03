create index if not exists change_history_org_detected_idx
  on change_history (org_id, detected_at desc, history_id desc);

create index if not exists report_runs_org_finished_success_idx
  on report_runs (org_id, finished_at desc, started_at desc, run_id desc)
  where status = 'succeeded' and finished_at is not null;

create index if not exists collection_checks_org_name_run_idx
  on collection_checks (org_id, check_name, run_id);

create index if not exists audit_coverage_gaps_org_run_idx
  on audit_coverage_gaps (org_id, run_id);

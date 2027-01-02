# The SQL that Unwind installs

`unwind init` runs [roles.sql](roles.sql) every time, then the files in `migrations/` that this database
doesn't have yet, in order, and then [event_triggers.sql](event_triggers.sql) if the server allows it.

A migration that was released is never edited, because databases that have it wouldn't get the change.
To change a function, add a migration with `create or replace function` and its whole new text. An
older file can therefore hold an older version of a function. This is where the current ones are:

| Function               | Current version                                               |
| ---------------------- | ------------------------------------------------------------- |
| `add_rule`             | [008_rule_approval.sql](migrations/008_rule_approval.sql)     |
| `add_seal`             | [019_confirmations.sql](migrations/019_confirmations.sql)     |
| `begin_migration`      | [003_tracking.sql](migrations/003_tracking.sql)               |
| `begin_removal`        | [016_seals.sql](migrations/016_seals.sql)                     |
| `capture`              | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `capture_target`       | [002_capture.sql](migrations/002_capture.sql)                 |
| `cells`                | [005_rules.sql](migrations/005_rules.sql)                     |
| `check_rule`           | [015_postgres_18.sql](migrations/015_postgres_18.sql)         |
| `check_rule_columns`   | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `count_old`            | [022_prune_in_steps.sql](migrations/022_prune_in_steps.sql)   |
| `current_action`       | [002_capture.sql](migrations/002_capture.sql)                 |
| `current_cells`        | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `decide_rule`          | [008_rule_approval.sql](migrations/008_rule_approval.sql)     |
| `distrust_code`        | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `drop_triggers`        | [003_tracking.sql](migrations/003_tracking.sql)               |
| `end_migration`        | [003_tracking.sql](migrations/003_tracking.sql)               |
| `end_removal`          | [016_seals.sql](migrations/016_seals.sql)                     |
| `ensure_action`        | [011_confirm_undo.sql](migrations/011_confirm_undo.sql)       |
| `exact_time`           | [016_seals.sql](migrations/016_seals.sql)                     |
| `find_account`         | [021_account_tables.sql](migrations/021_account_tables.sql)   |
| `find_company_account` | [023_company_sign_in.sql](migrations/023_company_sign_in.sql) |
| `find_cut`             | [022_prune_in_steps.sql](migrations/022_prune_in_steps.sql)   |
| `find_undo_request`    | [017_account_safety.sql](migrations/017_account_safety.sql)   |
| `finish_undo`          | [019_confirmations.sql](migrations/019_confirmations.sql)     |
| `foreign_code`         | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `foreign_code_now`     | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `forget`               | [019_confirmations.sql](migrations/019_confirmations.sql)     |
| `forget_entries`       | [018_plain_forget.sql](migrations/018_plain_forget.sql)       |
| `gains_nothing`        | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `guard_redact_rule`    | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `guard_truncate`       | [002_capture.sql](migrations/002_capture.sql)                 |
| `has_accounts`         | [023_company_sign_in.sql](migrations/023_company_sign_in.sql) |
| `install_triggers`     | [003_tracking.sql](migrations/003_tracking.sql)               |
| `is_harmless`          | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `may_undo`             | [023_company_sign_in.sql](migrations/023_company_sign_in.sql) |
| `net_changes`          | [011_confirm_undo.sql](migrations/011_confirm_undo.sql)       |
| `on_alter`             | [event_triggers.sql](event_triggers.sql)                      |
| `on_drop`              | [event_triggers.sql](event_triggers.sql)                      |
| `on_log_removed`       | [016_seals.sql](migrations/016_seals.sql)                     |
| `on_rule_change`       | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `on_table_tracked`     | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `primary_key`          | [003_tracking.sql](migrations/003_tracking.sql)               |
| `prune_cutoff`         | [022_prune_in_steps.sql](migrations/022_prune_in_steps.sql)   |
| `prune_entries`        | [022_prune_in_steps.sql](migrations/022_prune_in_steps.sql)   |
| `prune_step`           | [022_prune_in_steps.sql](migrations/022_prune_in_steps.sql)   |
| `qualified_name`       | [003_tracking.sql](migrations/003_tracking.sql)               |
| `record_attempt`       | [006_apply.sql](migrations/006_apply.sql)                     |
| `record_refusal`       | [013_refusal_limits.sql](migrations/013_refusal_limits.sql)   |
| `record_schema_change` | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `recordable`           | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `refresh_redacted`     | [015_postgres_18.sql](migrations/015_postgres_18.sql)         |
| `request_undo`         | [017_account_safety.sql](migrations/017_account_safety.sql)   |
| `require_column`       | [005_rules.sql](migrations/005_rules.sql)                     |
| `same_key`             | [007_housekeeping.sql](migrations/007_housekeeping.sql)       |
| `schema_drift`         | [003_tracking.sql](migrations/003_tracking.sql)               |
| `scrub`                | [016_seals.sql](migrations/016_seals.sql)                     |
| `scrub_entries`        | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `sees_all_rows`        | [010_unrecorded.sql](migrations/010_unrecorded.sql)           |
| `table_layout`         | [003_tracking.sql](migrations/003_tracking.sql)               |
| `track`                | [003_tracking.sql](migrations/003_tracking.sql)               |
| `trust_code`           | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `undo_problem`         | [011_confirm_undo.sql](migrations/011_confirm_undo.sql)       |
| `untouchable_columns`  | [012_foreign_code.sql](migrations/012_foreign_code.sql)       |
| `untrack`              | [003_tracking.sql](migrations/003_tracking.sql)               |

A test compares this list with the files, and another one with a real database.

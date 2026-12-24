//! DDL for the process database, copied byte for byte from the TypeScript
//! `sqlite-schema.ts` it replaced. SQLite stores each `CREATE` statement's
//! text in `sqlite_master`, so the whitespace inside these literals is part of
//! the schema: do not reformat them. `tests/store_schema.rs` pins the result.

pub(super) const PROCESSES: &str = r#"
            CREATE TABLE IF NOT EXISTS processes (
                id                    TEXT PRIMARY KEY,
                workspace_id          TEXT NOT NULL,
                type                  TEXT,
                prompt_preview        TEXT,
                full_prompt           TEXT,
                status                TEXT NOT NULL,
                start_time            TEXT NOT NULL,
                end_time              TEXT,
                error                 TEXT,
                result                TEXT,
                result_file_path      TEXT,
                raw_stdout_file_path  TEXT,
                metadata              TEXT,
                group_metadata        TEXT,
                structured_result     TEXT,
                parent_process_id     TEXT,
                sdk_session_id        TEXT,
                active_provider_session TEXT,
                backend               TEXT,
                working_directory     TEXT,
                title                 TEXT,
                custom_title          TEXT,
                last_message_preview  TEXT,
                token_limit           INTEGER,
                current_tokens        INTEGER,
                system_tokens         INTEGER,
                tool_definitions_tokens INTEGER,
                conversation_tokens   INTEGER,
                cumulative_token_usage TEXT,
                stale                 INTEGER DEFAULT 0,
                data_file_path        TEXT,
                archived              INTEGER DEFAULT 0,
                pinned_at             TEXT,
                seen_at               TEXT,
                last_event_at         TEXT
            )
        "#;

pub(super) const CONVERSATION_TURNS: &str = r#"
            CREATE TABLE IF NOT EXISTS conversation_turns (
                id                INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                turn_index        INTEGER NOT NULL,
                role              TEXT NOT NULL,
                content           TEXT,
                timestamp         TEXT NOT NULL,
                streaming         INTEGER DEFAULT 0,
                interrupted       INTEGER DEFAULT 0,
                interruption_reason TEXT,
                tool_calls        TEXT,
                timeline          TEXT,
                images            TEXT,
                historical        INTEGER DEFAULT 0,
                suggestions       TEXT,
                token_usage       TEXT,
                paste_externalized INTEGER DEFAULT 0,
                deleted_at        TEXT,
                pinned_at         TEXT,
                archived          INTEGER DEFAULT 0,
                model             TEXT,
                mode              TEXT,
                sdk_event_id      TEXT,
                display_only      INTEGER DEFAULT 0,
                compaction_summary TEXT,
                repo_group_context TEXT,
                chat_mode_context TEXT,
                provider          TEXT,
                segment_id        TEXT,
                relay_request_id  TEXT,
                turn_source       TEXT,
                attachment_context TEXT,
                UNIQUE(process_id, turn_index)
            )
        "#;

pub(super) const CONVERSATION_FILE_DATA: &str = r#"
            CREATE TABLE IF NOT EXISTS conversation_file_data (
                process_id TEXT NOT NULL,
                turn_index INTEGER NOT NULL,
                file_index INTEGER NOT NULL,
                data BLOB NOT NULL,
                PRIMARY KEY (process_id, turn_index, file_index),
                FOREIGN KEY (process_id, turn_index)
                    REFERENCES conversation_turns(process_id, turn_index) ON DELETE CASCADE
            )
        "#;

pub(super) const WORKSPACES: &str = r#"
            CREATE TABLE IF NOT EXISTS workspaces (
                id                   TEXT PRIMARY KEY,
                name                 TEXT NOT NULL,
                root_path            TEXT NOT NULL,
                color                TEXT,
                remote_url           TEXT,
                description          TEXT,
                enabled_mcp_servers  TEXT,
                disabled_skills      TEXT,
                extra_skill_folders  TEXT,
                virtual              INTEGER DEFAULT 0
            )
        "#;

pub(super) const QUEUE_TASKS: &str = r#"
            CREATE TABLE IF NOT EXISTS queue_tasks (
                id                TEXT PRIMARY KEY,
                repo_id           TEXT NOT NULL,
                folder_path       TEXT,
                type              TEXT NOT NULL,
                priority          TEXT NOT NULL DEFAULT 'normal',
                status            TEXT NOT NULL DEFAULT 'queued',
                created_at        INTEGER NOT NULL,
                started_at        INTEGER,
                completed_at      INTEGER,
                display_name      TEXT,
                process_id        TEXT,
                error             TEXT,
                retry_count       INTEGER DEFAULT 0,
                concurrency_mode  TEXT,
                frozen            INTEGER DEFAULT 0,
                frozen_until      INTEGER,
                admitted          INTEGER DEFAULT 0,
                kind              TEXT NOT NULL DEFAULT 'task',
                queue_position    INTEGER,
                duration_hours    INTEGER,
                scope             TEXT,
                bot_control       TEXT,
                payload           TEXT NOT NULL DEFAULT '{}',
                config            TEXT NOT NULL DEFAULT '{}',
                result            TEXT
            )
        "#;

pub(super) const QUEUE_REPO_STATE: &str = r#"
            CREATE TABLE IF NOT EXISTS queue_repo_state (
                repo_id                  TEXT PRIMARY KEY,
                is_paused                INTEGER DEFAULT 0,
                pause_reason             TEXT,
                queue_paused             INTEGER DEFAULT 0,
                queue_paused_until       INTEGER,
                autopilot_paused         INTEGER DEFAULT 0,
                autopilot_paused_until   INTEGER,
                task_delay_minutes       INTEGER,
                autopilot_task_delay_minutes INTEGER,
                pr_gate                  TEXT
            )
        "#;

pub(super) const SCHEDULE_RUNS: &str = r#"
            CREATE TABLE IF NOT EXISTS schedule_runs (
                id            TEXT PRIMARY KEY,
                schedule_id   TEXT NOT NULL,
                repo_id       TEXT NOT NULL,
                started_at    TEXT NOT NULL,
                completed_at  TEXT,
                status        TEXT NOT NULL,
                trigger       TEXT NOT NULL DEFAULT 'cron',
                summary       TEXT,
                error         TEXT,
                duration_ms   INTEGER,
                process_id    TEXT,
                task_id       TEXT
            )
        "#;

pub(super) const CRONS: &str = r#"
            CREATE TABLE IF NOT EXISTS crons (
                id                    TEXT PRIMARY KEY,
                process_id            TEXT NOT NULL,
                description           TEXT NOT NULL DEFAULT '',
                interval_ms           INTEGER NOT NULL,
                status                TEXT NOT NULL DEFAULT 'active',
                created_at            TEXT NOT NULL,
                last_tick_at          TEXT,
                next_tick_at          TEXT,
                tick_count            INTEGER NOT NULL DEFAULT 0,
                consecutive_failures  INTEGER NOT NULL DEFAULT 0,
                expires_at            TEXT NOT NULL,
                paused_reason         TEXT,
                prompt                TEXT NOT NULL DEFAULT '',
                model                 TEXT
            )
        "#;

pub(super) const WAKEUPS: &str = r#"
            CREATE TABLE IF NOT EXISTS wakeups (
                id              TEXT PRIMARY KEY,
                process_id      TEXT NOT NULL,
                prompt          TEXT NOT NULL DEFAULT '',
                model           TEXT,
                status          TEXT NOT NULL DEFAULT 'pending',
                created_at      TEXT NOT NULL,
                fires_at        TEXT NOT NULL,
                fired_at        TEXT,
                failure_reason  TEXT,
                workspace_id    TEXT
            )
        "#;

pub(super) const CONVERSATION_SEARCH: &str = r#"
            CREATE VIRTUAL TABLE IF NOT EXISTS conversation_search
            USING fts5(
                content,
                tokenize='unicode61 remove_diacritics 2'
            )
        "#;

pub(super) const CONVERSATION_SEARCH_AD: &str = r#"
            CREATE TRIGGER IF NOT EXISTS conversation_search_ad
            AFTER DELETE ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;
            END
        "#;

pub(super) const BASE_INDEXES: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_processes_workspace_id
                ON processes(workspace_id);

            CREATE INDEX IF NOT EXISTS idx_processes_status
                ON processes(status);

            CREATE INDEX IF NOT EXISTS idx_processes_type
                ON processes(type);

            CREATE INDEX IF NOT EXISTS idx_processes_start_time
                ON processes(start_time);

            CREATE INDEX IF NOT EXISTS idx_processes_ws_status_activity
                ON processes(workspace_id, status, last_event_at DESC);

            CREATE INDEX IF NOT EXISTS idx_processes_parent
                ON processes(parent_process_id);

            CREATE INDEX IF NOT EXISTS idx_processes_sdk_session
                ON processes(sdk_session_id);

            CREATE INDEX IF NOT EXISTS idx_processes_active
                ON processes(archived, status, start_time)
                WHERE archived = 0;

            CREATE INDEX IF NOT EXISTS idx_turns_process_id
                ON conversation_turns(process_id, turn_index);

            CREATE INDEX IF NOT EXISTS idx_turns_streaming
                ON conversation_turns(process_id)
                WHERE streaming = 1;

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_repo_id
                ON queue_tasks(repo_id);

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_status
                ON queue_tasks(status);

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_repo_position
                ON queue_tasks(repo_id, queue_position);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_id
                ON schedule_runs(schedule_id);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_repo_id
                ON schedule_runs(repo_id);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_status
                ON schedule_runs(status);

            CREATE INDEX IF NOT EXISTS idx_crons_process_id
                ON crons(process_id);

            CREATE INDEX IF NOT EXISTS idx_crons_status
                ON crons(status);

            CREATE INDEX IF NOT EXISTS idx_wakeups_process_id
                ON wakeups(process_id);

            CREATE INDEX IF NOT EXISTS idx_wakeups_status
                ON wakeups(status);

            CREATE INDEX IF NOT EXISTS idx_wakeups_workspace_id
                ON wakeups(workspace_id);
        "#;

pub(super) const COMMIT_CHAT_BINDINGS: &str = r#"
            CREATE TABLE IF NOT EXISTS commit_chat_bindings (
                workspace_id  TEXT NOT NULL,
                commit_hash   TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, commit_hash)
            )
        "#;

pub(super) const COMMIT_CHAT_BINDINGS_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_commit_chat_bindings_workspace
                ON commit_chat_bindings(workspace_id);
        "#;

pub(super) const NOTE_CHAT_BINDINGS: &str = r#"
            CREATE TABLE IF NOT EXISTS note_chat_bindings (
                workspace_id  TEXT NOT NULL,
                note_path     TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, note_path)
            )
        "#;

pub(super) const NOTE_CHAT_BINDINGS_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_note_chat_bindings_task
                ON note_chat_bindings(workspace_id, task_id);
        "#;

pub(super) const PULL_REQUEST_CHAT_BINDINGS: &str = r#"
            CREATE TABLE IF NOT EXISTS pull_request_chat_bindings (
                workspace_id  TEXT NOT NULL,
                pr_id         TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, pr_id)
            )
        "#;

pub(super) const PULL_REQUEST_CHAT_BINDINGS_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_pull_request_chat_bindings_workspace
                ON pull_request_chat_bindings(workspace_id);
        "#;

pub(super) const WORK_ITEM_CHAT_BINDINGS: &str = r#"
            CREATE TABLE IF NOT EXISTS work_item_chat_bindings (
                workspace_id  TEXT NOT NULL,
                work_item_id  TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, work_item_id)
            )
        "#;

pub(super) const WORK_ITEM_CHAT_BINDINGS_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_work_item_chat_bindings_workspace
                ON work_item_chat_bindings(workspace_id);
        "#;

pub(super) const TASK_GROUPS: &str = r#"
            CREATE TABLE IF NOT EXISTS task_groups (
                workspace_id       TEXT NOT NULL,
                group_id           TEXT NOT NULL,
                type               TEXT NOT NULL,
                title              TEXT,
                status             TEXT NOT NULL DEFAULT 'draft',
                hidden             INTEGER DEFAULT 0,
                origin_process_id  TEXT,
                parent_group_id    TEXT,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL,
                completed_at       TEXT,
                extra              TEXT,
                PRIMARY KEY (workspace_id, group_id)
            )
        "#;

pub(super) const TASK_GROUP_MEMBERS: &str = r#"
            CREATE TABLE IF NOT EXISTS task_group_members (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                workspace_id  TEXT NOT NULL,
                group_id      TEXT NOT NULL,
                role          TEXT NOT NULL,
                task_id       TEXT,
                process_id    TEXT,
                item_key      TEXT,
                member_index  INTEGER,
                linked_at     TEXT NOT NULL
            )
        "#;

pub(super) const TASK_GROUP_INDEXES: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_task_groups_workspace_type
                ON task_groups(workspace_id, type);

            CREATE INDEX IF NOT EXISTS idx_task_group_members_group
                ON task_group_members(workspace_id, group_id);

            CREATE INDEX IF NOT EXISTS idx_task_group_members_process
                ON task_group_members(process_id);
        "#;

pub(super) const PROCESSES_WS_SEEN_INDEX: &str = r#"
                CREATE INDEX IF NOT EXISTS idx_processes_ws_seen
                    ON processes(workspace_id, status, end_time, seen_at, id)
            "#;

pub(super) const PROCESSES_ACTIVITY_INDEXES: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_processes_ws_activity
                ON processes(workspace_id, last_event_at DESC);
            CREATE INDEX IF NOT EXISTS idx_processes_activity
                ON processes(last_event_at DESC);
            CREATE INDEX IF NOT EXISTS idx_processes_ws_unarchived_activity
                ON processes(workspace_id, last_event_at DESC) WHERE archived = 0;
        "#;

/// Chat list heads (`listProcessHeads`): every column the list sorts, counts
/// and filters on, plus two flags derived from `metadata`, so the read never
/// touches a `processes` row. Rows keep large values (`full_prompt`,
/// `metadata`) before the late columns, and walking their overflow pages cost
/// ~90 ms of blocked event loop per list on a 4,000-chat project.
pub(super) const PROCESSES_HEADS_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_processes_ws_heads
                ON processes(workspace_id, status, id, type, archived, pinned_at, start_time, end_time, last_event_at,
                    (CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.dreamStep') END IS NOT NULL),
                    (CASE WHEN json_valid(metadata) THEN COALESCE(json_array_length(metadata, '$.__pendingAskUser'), 0) > 0
                        OR json_type(metadata, '$.threadResolution') IS NOT NULL END IS 1))
        "#;

pub(super) const SENTINEL_MIRROR_DELIVERY_INDEXES: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_sending
                ON sentinel_mirror_deliveries(seq) WHERE state = 'sending';
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_workspace_heads
                ON sentinel_mirror_deliveries(workspace_id, destination_key, seq)
                WHERE state NOT IN ('delivered', 'cancelled');
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_staged_answers
                ON sentinel_mirror_deliveries(workspace_id)
                WHERE role = 'assistant' AND state = 'admitting';
        "#;

pub(super) const SENTINEL_MIRROR_MIGRATIONS: &str =
    r#"CREATE TABLE IF NOT EXISTS sentinel_mirror_migrations (id TEXT PRIMARY KEY)"#;

pub(super) const TURNS_RELAY_REQUEST_INDEX: &str = r#"
            CREATE INDEX IF NOT EXISTS idx_turns_relay_request
                ON conversation_turns(process_id, relay_request_id)
                WHERE relay_request_id IS NOT NULL;
        "#;

pub(super) const RELAY_AND_MIRROR_SCHEMA: &str = r#"
        CREATE INDEX IF NOT EXISTS idx_turns_process_role
            ON conversation_turns(process_id, role, turn_index);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_requests (
            workspace_id  TEXT NOT NULL,
            process_id    TEXT NOT NULL,
            request_id    TEXT NOT NULL,
            connector     TEXT NOT NULL,
            chat_key      TEXT NOT NULL,
            thread_id     TEXT,
            binding_id    TEXT NOT NULL,
            admission     TEXT NOT NULL CHECK (admission IN ('staged', 'accepted', 'rejected')),
            answer        TEXT NOT NULL CHECK (answer IN ('awaiting', 'materialized', 'suppressed')),
            seq           INTEGER NOT NULL,
            created_at    TEXT NOT NULL,
            PRIMARY KEY (workspace_id, process_id, request_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_requests_active
            ON sentinel_mirror_requests(seq)
            WHERE admission = 'staged' OR (admission = 'accepted' AND answer = 'awaiting');

        CREATE TABLE IF NOT EXISTS sentinel_mirror_deliveries (
            event_id              TEXT PRIMARY KEY,
            workspace_id          TEXT NOT NULL,
            process_id            TEXT NOT NULL,
            request_id            TEXT NOT NULL,
            role                  TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
            connector             TEXT NOT NULL,
            chat_key              TEXT NOT NULL,
            thread_id             TEXT,
            binding_id            TEXT NOT NULL,
            destination_key       TEXT NOT NULL,
            content               TEXT NOT NULL,
            attachments           TEXT,
            chunks                TEXT NOT NULL DEFAULT '[]',
            state                 TEXT NOT NULL,
            next_part             INTEGER NOT NULL DEFAULT 0,
            attempt_id            TEXT,
            attempted_part_count  INTEGER NOT NULL DEFAULT 0,
            cancel_requested      INTEGER NOT NULL DEFAULT 0,
            failure               TEXT,
            reported_failure      TEXT,
            retry_count           INTEGER,
            next_attempt_at       TEXT,
            seq                   INTEGER NOT NULL,
            created_at            TEXT NOT NULL,
            UNIQUE (workspace_id, process_id, request_id, role)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_seq
            ON sentinel_mirror_deliveries(seq);

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_request
            ON sentinel_mirror_deliveries(request_id, role);

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_heads
            ON sentinel_mirror_deliveries(destination_key, seq)
            WHERE state NOT IN ('delivered', 'cancelled');

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_retry
            ON sentinel_mirror_deliveries(next_attempt_at)
            WHERE state = 'retryable' AND next_attempt_at IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_unreported
            ON sentinel_mirror_deliveries(seq)
            WHERE failure IS NOT NULL AND failure <> 'admission-rejected'
                AND (reported_failure IS NULL OR reported_failure <> failure);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_receipts (
            event_id         TEXT NOT NULL,
            part_index       INTEGER NOT NULL,
            outbound_id      TEXT NOT NULL,
            connector        TEXT NOT NULL,
            chat_key         TEXT NOT NULL,
            thread_id        TEXT,
            acknowledged_at  TEXT NOT NULL,
            PRIMARY KEY (event_id, part_index)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_receipts_outbound
            ON sentinel_mirror_receipts(connector, chat_key, thread_id, outbound_id);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_imports (
            workspace_id  TEXT PRIMARY KEY,
            imported_at   TEXT NOT NULL,
            row_count     INTEGER NOT NULL
        );
    "#;

/// `{streaming}`, `{fields}` and `{visibility}` are filled from the turn
/// table's columns, as the TypeScript template did.
pub(super) const HISTORY_REVISION_TRIGGERS: &str = r#"
        DROP TRIGGER IF EXISTS history_turn_update;
        CREATE TRIGGER history_turn_update AFTER UPDATE ON conversation_turns
        WHEN ({streaming} AND ({fields}))
            {visibility}
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = OLD.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_delete AFTER DELETE ON conversation_turns
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = OLD.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_insert AFTER INSERT ON conversation_turns
        WHEN NEW.turn_index < (SELECT MAX(turn_index) FROM conversation_turns WHERE process_id = NEW.process_id)
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_replace BEFORE INSERT ON conversation_turns
        WHEN EXISTS (SELECT 1 FROM conversation_turns WHERE process_id = NEW.process_id AND turn_index = NEW.turn_index)
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id;
        END;
        DROP TRIGGER IF EXISTS history_compaction_complete;
        CREATE TRIGGER history_compaction_complete AFTER UPDATE OF metadata ON processes
        WHEN CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.compaction.state') END = 'completed'
            AND CASE WHEN json_valid(OLD.metadata) THEN json_extract(OLD.metadata, '$.compaction') END
                IS NOT CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.compaction') END
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.id;
        END;
    "#;

pub(super) const BAILEYS_ARCHIVE: &str = r#"
            CREATE TABLE {table}_baileys_archive AS SELECT * FROM {table} WHERE connector = 'whatsapp';
            DELETE FROM {table} WHERE connector = 'whatsapp';
        "#;

/// `result` and `structured_result` live here, out of the `processes` row.
/// SQLite reads a row's columns in order, so a large `result` in the row made
/// every read of a later column (metadata, title, last_event_at...) walk its
/// overflow pages: listing one project read ~2 GB on a 7 GB database.
pub(super) const PROCESS_RESULTS: &str = r#"
            CREATE TABLE IF NOT EXISTS process_results (
                process_id        TEXT PRIMARY KEY,
                result            TEXT,
                structured_result TEXT
            );
            CREATE TRIGGER IF NOT EXISTS process_results_delete
            AFTER DELETE ON processes BEGIN
                DELETE FROM process_results WHERE process_id = OLD.id;
            END;
        "#;

/// V42 -> V43: move results still stored in `processes` rows to
/// `process_results`. A value already in `process_results` is replaced, since
/// the row's copy can only be newer (an older build wrote it).
pub(super) const MOVE_PROCESS_RESULTS: &str = r#"
            INSERT OR REPLACE INTO process_results (process_id, result, structured_result)
                SELECT id, result, structured_result FROM processes
                WHERE result IS NOT NULL OR structured_result IS NOT NULL;
            UPDATE processes SET result = NULL, structured_result = NULL
                WHERE result IS NOT NULL OR structured_result IS NOT NULL;
        "#;

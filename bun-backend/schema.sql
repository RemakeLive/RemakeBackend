CREATE TABLE IF NOT EXISTS cloud_workspace_cursors (
            user_id TEXT PRIMARY KEY,
            cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0),
            write_epoch INTEGER NOT NULL DEFAULT 0 CHECK (write_epoch >= 0),
            write_epoch_required INTEGER NOT NULL DEFAULT 0 CHECK (write_epoch_required IN (0,1))
        );
CREATE TABLE IF NOT EXISTS cloud_workspace_records (
            user_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
            revision INTEGER NOT NULL CHECK (revision > 0),
            value TEXT,
            deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
            PRIMARY KEY (user_id, collection, key),
            CHECK ((deleted AND value IS NULL) OR (NOT deleted AND value IS NOT NULL))
        );
CREATE TABLE IF NOT EXISTS cloud_workspace_changes (
            user_id TEXT NOT NULL,
            cursor INTEGER NOT NULL CHECK (cursor > 0),
            collection TEXT NOT NULL,
            key TEXT NOT NULL,
            value TEXT,
            deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
            PRIMARY KEY (user_id, cursor),
            CHECK ((deleted AND value IS NULL) OR (NOT deleted AND value IS NOT NULL))
        );
CREATE TABLE IF NOT EXISTS cloud_account_roles(
            user_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin','moderator')),
            PRIMARY KEY(user_id, role)
        );
CREATE TABLE IF NOT EXISTS cloud_audit_events(
            id TEXT PRIMARY KEY,
            actor_user_id TEXT NOT NULL,
            publisher_id TEXT,
            target_user_id TEXT,
            old_role TEXT,
            new_role TEXT,
            subject_id TEXT,
            deleted_publisher_id TEXT,
            action TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_library_documents(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            slug TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
            published_revision INTEGER,
            fork_of_document TEXT,
            fork_of_revision INTEGER,
            created_at TEXT NOT NULL,
            UNIQUE(owner_user_id, kind, slug)
        );
CREATE TABLE IF NOT EXISTS cloud_library_versions(
            document_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            title TEXT NOT NULL,
            document TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'draft',
            reviewed_by TEXT,
            reason TEXT,
            created_at TEXT NOT NULL,
            PRIMARY KEY(document_id, revision)
        );
CREATE INDEX IF NOT EXISTS cloud_library_owner_kind_idx ON cloud_library_documents(owner_user_id, kind, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS cloud_assets (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            mime TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            size INTEGER NOT NULL,
            content BLOB NOT NULL,
            label TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(owner_user_id, sha256)
        );
CREATE INDEX IF NOT EXISTS cloud_assets_owner_recent_idx ON cloud_assets(owner_user_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS cloud_notifications(
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL DEFAULT '',
            subject_id TEXT,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
CREATE INDEX IF NOT EXISTS cloud_notifications_user_recent_idx ON cloud_notifications(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS cloud_backups(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            manifest TEXT NOT NULL,
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
            workspace_records INTEGER NOT NULL CHECK (workspace_records >= 0),
            library_documents INTEGER NOT NULL CHECK (library_documents >= 0),
            media_documents INTEGER NOT NULL CHECK (media_documents >= 0),
            assets INTEGER NOT NULL CHECK (assets >= 0),
            created_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_backups_owner_idx ON cloud_backups(owner_user_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS cloud_account_plan(
            user_id TEXT PRIMARY KEY,
            plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','max')),
            updated_at INTEGER NOT NULL DEFAULT 0
        );
CREATE INDEX IF NOT EXISTS cloud_account_plan_plan_idx ON cloud_account_plan(plan);
CREATE TABLE IF NOT EXISTS bun_throttle (scope TEXT PRIMARY KEY, started INTEGER NOT NULL, hits INTEGER NOT NULL);

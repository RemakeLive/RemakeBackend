-- Fresh Cloud schema from the isolated Rust SQLite reference. Bun owns its migration ledger.
CREATE TABLE IF NOT EXISTS cloud_sync_cursors (
            user_id TEXT PRIMARY KEY,
            cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0)
        );
CREATE TABLE IF NOT EXISTS cloud_sync_records (
            user_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            key TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            value TEXT,
            deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
            PRIMARY KEY (user_id, collection, key),
            CHECK ((deleted AND value IS NULL) OR (NOT deleted AND value IS NOT NULL))
        );
CREATE TABLE IF NOT EXISTS cloud_sync_changes (
            user_id TEXT NOT NULL,
            cursor INTEGER NOT NULL,
            collection TEXT NOT NULL,
            key TEXT NOT NULL,
            value TEXT,
            deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
            PRIMARY KEY (user_id, cursor),
            CHECK ((deleted AND value IS NULL) OR (NOT deleted AND value IS NOT NULL))
        );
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
CREATE TABLE IF NOT EXISTS cloud_registry_generations(
            id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL UNIQUE CHECK (generation >= 1),
            candidate_id TEXT,
            inventory_sha256 TEXT NOT NULL DEFAULT '',
            manifest_sha256 TEXT NOT NULL DEFAULT '',
            root_fingerprint TEXT NOT NULL DEFAULT '',
            index_key_id TEXT NOT NULL DEFAULT '',
            release_count INTEGER NOT NULL DEFAULT 0,
            file_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK (status IN ('staged','active','superseded','rolled_back')),
            created_at TEXT NOT NULL DEFAULT '',
            activated_at TEXT,
            activated_by TEXT,
            superseded_by INTEGER
        );
CREATE UNIQUE INDEX IF NOT EXISTS cloud_registry_one_active ON cloud_registry_generations(status) WHERE status='active';
CREATE TABLE IF NOT EXISTS cloud_registry_generation_files(
            generation INTEGER NOT NULL,
            path TEXT NOT NULL,
            object_key TEXT NOT NULL,
            version_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size INTEGER NOT NULL,
            PRIMARY KEY(generation,path)
        );
CREATE TABLE IF NOT EXISTS cloud_publishers(
            id TEXT PRIMARY KEY,
            namespace TEXT UNIQUE,
            status TEXT NOT NULL CHECK (status IN ('pending','approved','suspended')),
            created_at TEXT NOT NULL DEFAULT ''
        );
CREATE TABLE IF NOT EXISTS cloud_publisher_keys(
            id TEXT PRIMARY KEY,
            publisher_id TEXT NOT NULL,
            key_id TEXT NOT NULL DEFAULT '',
            public_key TEXT NOT NULL DEFAULT '',
            fingerprint TEXT,
            status TEXT NOT NULL CHECK (status IN ('pending','approved','revoked')),
            requested_by TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT ''
        );
CREATE TABLE IF NOT EXISTS cloud_registry_generation_releases(
            generation INTEGER NOT NULL,
            plugin_id TEXT NOT NULL,
            version TEXT NOT NULL,
            target TEXT NOT NULL DEFAULT 'any',
            release_id TEXT NOT NULL,
            sha256 TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0, object_key TEXT NOT NULL DEFAULT '', version_id TEXT NOT NULL DEFAULT '', advisory_severity TEXT, advisory_message TEXT, advisory_url TEXT,
            PRIMARY KEY(generation, plugin_id, version, target, release_id)
        );
CREATE TABLE IF NOT EXISTS cloud_account_plan(
            user_id TEXT PRIMARY KEY,
            plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','max')),
            updated_at INTEGER NOT NULL DEFAULT 0
        );
CREATE INDEX IF NOT EXISTS cloud_account_plan_plan_idx ON cloud_account_plan(plan);
CREATE TABLE IF NOT EXISTS cloud_step_up_grants(
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            action TEXT NOT NULL,
            publisher_id TEXT NOT NULL,
            key_id TEXT,
            method TEXT NOT NULL,
            consumed_at TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_step_up_oauth_states(
            state TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            action TEXT NOT NULL,
            publisher_id TEXT NOT NULL,
            key_id TEXT,
            nonce TEXT NOT NULL,
            code_verifier TEXT NOT NULL,
            redirect_uri TEXT NOT NULL,
            return_to TEXT NOT NULL,
            consumed_at TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_publisher_memberships(
            publisher_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('owner','admin','publisher','viewer')),
            PRIMARY KEY(publisher_id,user_id)
        );
CREATE INDEX IF NOT EXISTS cloud_memberships_user_idx ON cloud_publisher_memberships(user_id);
CREATE TABLE IF NOT EXISTS cloud_publisher_transfers(
            publisher_id TEXT PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            offered_by TEXT NOT NULL,
            recipient TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_publisher_key_challenges(
            id TEXT PRIMARY KEY,
            publisher_id TEXT NOT NULL,
            actor_user_id TEXT NOT NULL,
            nonce TEXT NOT NULL,
            consumed_at TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_temporary_log_approvals(
            id TEXT PRIMARY KEY,
            actor_user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            publisher_id TEXT NOT NULL,
            key_id TEXT,
            code_digest TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            consumed_at TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_integration_connections(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            label TEXT NOT NULL,
            secret_sealed BLOB,
            status TEXT NOT NULL CHECK (status IN ('active','revoked')),
            created_at TEXT NOT NULL,
            revoked_at TEXT
        );
CREATE INDEX IF NOT EXISTS cloud_integration_connections_owner_idx ON cloud_integration_connections(owner_user_id,id);
CREATE TABLE IF NOT EXISTS cloud_integration_events(
            connection_id TEXT NOT NULL REFERENCES cloud_integration_connections(id) ON DELETE CASCADE,
            delivery_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            received_at TEXT NOT NULL,
            PRIMARY KEY(connection_id,delivery_id)
        );
CREATE INDEX IF NOT EXISTS cloud_integration_events_recent_idx ON cloud_integration_events(connection_id,received_at);
CREATE TABLE IF NOT EXISTS cloud_upload_sessions(
            id TEXT PRIMARY KEY,
            publisher_id TEXT NOT NULL REFERENCES cloud_publishers(id),
            requested_by TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            expected_size INTEGER NOT NULL,
            expected_sha256 TEXT NOT NULL,
            object_key TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL CHECK (status IN ('pending','quarantined')),
            expires_at TEXT NOT NULL,
            version_id TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(publisher_id,idempotency_key),
            UNIQUE(id,publisher_id)
        );
CREATE INDEX IF NOT EXISTS cloud_upload_sessions_active_idx ON cloud_upload_sessions(publisher_id,expires_at);
CREATE TABLE IF NOT EXISTS cloud_verification_jobs(
            upload_id TEXT PRIMARY KEY REFERENCES cloud_upload_sessions(id),
            release_id TEXT UNIQUE,
            status TEXT NOT NULL CHECK (status IN ('queued','running','integrity_passed','antivirus_passed','rejected','failed')),
            lease_id TEXT,
            lease_expires_at TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            result_class TEXT,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_plugin_releases(
            id TEXT PRIMARY KEY,
            publisher_id TEXT NOT NULL REFERENCES cloud_publishers(id),
            upload_id TEXT NOT NULL UNIQUE,
            publisher_key_id TEXT NOT NULL,
            plugin_id TEXT NOT NULL,
            version TEXT NOT NULL,
            target TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('awaiting_verification','integrity_passed','antivirus_passed','review_approved','review_rejected','rejected','verified')),
            requested_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            display_name TEXT,
            summary TEXT,
            categories TEXT NOT NULL DEFAULT '[]',
            authors TEXT NOT NULL DEFAULT '[]',
            engine TEXT,
            homepage TEXT,
            dependencies TEXT NOT NULL DEFAULT '{}',
            UNIQUE(plugin_id,version,target),
            FOREIGN KEY(upload_id,publisher_id) REFERENCES cloud_upload_sessions(id,publisher_id),
            FOREIGN KEY(publisher_key_id,publisher_id) REFERENCES cloud_publisher_keys(id,publisher_id)
        );
CREATE UNIQUE INDEX IF NOT EXISTS cloud_publisher_keys_id_publisher_uidx ON cloud_publisher_keys(id,publisher_id);
CREATE INDEX IF NOT EXISTS cloud_plugin_releases_publisher_idx ON cloud_plugin_releases(publisher_id,created_at,id);
CREATE TABLE IF NOT EXISTS cloud_moderation_events(
            id TEXT PRIMARY KEY,
            release_id TEXT NOT NULL UNIQUE REFERENCES cloud_plugin_releases(id),
            actor_user_id TEXT NOT NULL,
            decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
            reason_code TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_publication_jobs(
            id TEXT PRIMARY KEY,
            release_id TEXT NOT NULL UNIQUE REFERENCES cloud_plugin_releases(id),
            requested_by TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('queued','running','prepared','published','blocked','rejected','failed')),
            lease_id TEXT,
            lease_expires_at TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            result_class TEXT,
            prepared_key TEXT,
            prepared_version_id TEXT,
            created_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_publication_jobs_claim_idx ON cloud_publication_jobs(created_at,id);
CREATE TABLE IF NOT EXISTS cloud_release_yanks(
            release_id TEXT PRIMARY KEY REFERENCES cloud_plugin_releases(id),
            yanked_by TEXT NOT NULL,
            reason TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_release_advisories(
            release_id TEXT PRIMARY KEY REFERENCES cloud_plugin_releases(id),
            severity TEXT NOT NULL,
            message TEXT NOT NULL,
            url TEXT,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_snapshot_candidates(
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL CHECK (status='candidate'),
            root_fingerprint TEXT NOT NULL,
            inventory_sha256 TEXT NOT NULL,
            release_count INTEGER NOT NULL CHECK (release_count BETWEEN 1 AND 10000),
            file_count INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND 41000),
            created_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_snapshot_candidate_releases(
            candidate_id TEXT NOT NULL REFERENCES cloud_snapshot_candidates(id),
            publication_job_id TEXT NOT NULL REFERENCES cloud_publication_jobs(id),
            prepared_key TEXT NOT NULL,
            prepared_version_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            PRIMARY KEY(candidate_id,publication_job_id)
        );
CREATE TABLE IF NOT EXISTS cloud_snapshot_candidate_files(
            candidate_id TEXT NOT NULL REFERENCES cloud_snapshot_candidates(id),
            path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 2048),
            sha256 TEXT NOT NULL,
            size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 134217728),
            object_key TEXT NOT NULL UNIQUE,
            version_id TEXT NOT NULL CHECK (length(version_id) BETWEEN 1 AND 1024 AND version_id<>'null'),
            PRIMARY KEY(candidate_id,path)
        );
CREATE TABLE IF NOT EXISTS cloud_snapshot_promotion_checks(
            id TEXT PRIMARY KEY,
            candidate_id TEXT NOT NULL REFERENCES cloud_snapshot_candidates(id),
            decision TEXT NOT NULL CHECK (decision IN ('verified','blocked')),
            operator TEXT NOT NULL CHECK (length(operator) BETWEEN 1 AND 80),
            reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1024),
            inventory_sha256 TEXT NOT NULL,
            manifest_sha256 TEXT,
            created_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_snapshot_promotion_checks_candidate_idx ON cloud_snapshot_promotion_checks(candidate_id);
CREATE TABLE IF NOT EXISTS cloud_registry_promotions(
            id TEXT PRIMARY KEY,
            generation INTEGER REFERENCES cloud_registry_generations(generation),
            candidate_id TEXT REFERENCES cloud_snapshot_candidates(id),
            decision TEXT NOT NULL CHECK (decision IN ('promoted','rolled_back','blocked','failed')),
            operator TEXT NOT NULL CHECK (length(operator) BETWEEN 1 AND 80),
            reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1024),
            created_at TEXT NOT NULL
        );
CREATE UNIQUE INDEX IF NOT EXISTS cloud_registry_generation_release_identity ON cloud_registry_generation_releases(generation,plugin_id,version,target);
CREATE TABLE IF NOT EXISTS cloud_remote_hosts(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
            protocol_version INTEGER NOT NULL CHECK(protocol_version BETWEEN 1 AND 100),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_remote_hosts_owner_idx ON cloud_remote_hosts(owner_user_id,id);
CREATE TABLE IF NOT EXISTS cloud_remote_devices(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
            label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
            kind TEXT NOT NULL CHECK(kind IN ('host','controller')),
            host_id TEXT REFERENCES cloud_remote_hosts(id),
            public_key BLOB NOT NULL UNIQUE CHECK(length(public_key)=32),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
            created_at TEXT NOT NULL,
            revoked_at TEXT,
            CHECK((kind='host' AND host_id IS NOT NULL) OR (kind='controller' AND host_id IS NULL))
        );
CREATE INDEX IF NOT EXISTS cloud_remote_devices_owner_idx ON cloud_remote_devices(owner_user_id,id);
CREATE TABLE IF NOT EXISTS cloud_remote_challenges(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
            purpose TEXT NOT NULL CHECK(purpose IN ('enroll','ticket','peer','peer-grant')),
            nonce BLOB NOT NULL CHECK(length(nonce)=32),
            binding_sha256 TEXT NOT NULL CHECK(length(binding_sha256)=64),
            expires_at TEXT NOT NULL,
            consumed_at TEXT
        );
CREATE TABLE IF NOT EXISTS cloud_remote_invitations(
            id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            created_by TEXT NOT NULL CHECK(length(created_by) BETWEEN 1 AND 256),
            token_sha256 TEXT NOT NULL UNIQUE CHECK(length(token_sha256)=64),
            requested_role TEXT NOT NULL CHECK(requested_role IN ('observer','moderator','automationEditor')),
            status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','redeemed','revoked')),
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            redeemed_at TEXT,
            recipient_user_id TEXT REFERENCES "user"(id) ON DELETE CASCADE
        );
CREATE INDEX IF NOT EXISTS cloud_remote_invitations_host_idx ON cloud_remote_invitations(host_id,id);
CREATE TABLE IF NOT EXISTS cloud_remote_requests(
            id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            invitation_id TEXT NOT NULL UNIQUE REFERENCES cloud_remote_invitations(id),
            requester_user_id TEXT NOT NULL CHECK(length(requester_user_id) BETWEEN 1 AND 256),
            device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            requested_role TEXT NOT NULL CHECK(requested_role IN ('observer','moderator','automationEditor')),
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied')),
            decided_by TEXT,
            created_at TEXT NOT NULL,
            decided_at TEXT
        );
CREATE INDEX IF NOT EXISTS cloud_remote_requests_host_idx ON cloud_remote_requests(host_id,status,id);
CREATE TABLE IF NOT EXISTS cloud_remote_grants(
            id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            requester_user_id TEXT NOT NULL CHECK(length(requester_user_id) BETWEEN 1 AND 256),
            request_id TEXT REFERENCES cloud_remote_requests(id),
            role TEXT NOT NULL CHECK(role IN ('observer','moderator','automationEditor','custom')),
            policy TEXT NOT NULL DEFAULT '{}' CHECK(json_type(policy)='object' AND length(policy)<=16384),
            status TEXT NOT NULL CHECK(status IN ('pendingHost','active','revoked')),
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
            confirmed_revision INTEGER CHECK(confirmed_revision IS NULL OR confirmed_revision>=1),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            CHECK(status<>'active' OR confirmed_revision=revision)
        );
CREATE UNIQUE INDEX IF NOT EXISTS cloud_remote_grants_live_device_idx ON cloud_remote_grants(host_id,device_id) WHERE status<>'revoked';
CREATE INDEX IF NOT EXISTS cloud_remote_grants_host_idx ON cloud_remote_grants(host_id,id);
CREATE TABLE IF NOT EXISTS cloud_remote_sessions(
            id TEXT PRIMARY KEY,
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            grant_id TEXT NOT NULL REFERENCES cloud_remote_grants(id),
            device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            grant_revision INTEGER NOT NULL CHECK(grant_revision>=1),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed','revoked')),
            opened_at TEXT NOT NULL,
            closed_at TEXT
        );
CREATE INDEX IF NOT EXISTS cloud_remote_sessions_host_idx ON cloud_remote_sessions(host_id,status,id);
CREATE TABLE IF NOT EXISTS cloud_remote_tickets(
            id TEXT PRIMARY KEY,
            token_sha256 TEXT NOT NULL UNIQUE CHECK(length(token_sha256)=64),
            role TEXT NOT NULL CHECK(role IN ('host','controller')),
            owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            grant_id TEXT REFERENCES cloud_remote_grants(id),
            grant_revision INTEGER,
            expires_at TEXT NOT NULL,
            consumed_at TEXT,
            CHECK((role='controller')=(grant_id IS NOT NULL))
        );
CREATE TABLE IF NOT EXISTS cloud_remote_commands(
            host_id TEXT NOT NULL REFERENCES cloud_remote_hosts(id),
            command_id TEXT NOT NULL CHECK(length(command_id) BETWEEN 8 AND 128),
            session_id TEXT NOT NULL REFERENCES cloud_remote_sessions(id),
            operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 64),
            args_sha256 TEXT NOT NULL CHECK(length(args_sha256)=64),
            status TEXT NOT NULL CHECK(status IN ('accepted','running','completed','failed','expired','cancelled','unknown','rejected')),
            code TEXT,
            result TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(host_id,command_id)
        );
CREATE INDEX IF NOT EXISTS cloud_remote_commands_open_idx ON cloud_remote_commands(host_id,status) WHERE status IN ('accepted','running');
CREATE TABLE IF NOT EXISTS cloud_remote_audit(
            id TEXT PRIMARY KEY,
            actor_user_id TEXT NOT NULL CHECK(length(actor_user_id) BETWEEN 1 AND 256),
            host_id TEXT REFERENCES cloud_remote_hosts(id),
            action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 64),
            subject_id TEXT NOT NULL CHECK(length(subject_id) BETWEEN 1 AND 128),
            created_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_remote_audit_host_idx ON cloud_remote_audit(host_id,created_at);
CREATE TABLE IF NOT EXISTS cloud_relay_nodes(
            node_id TEXT PRIMARY KEY CHECK(length(node_id) BETWEEN 1 AND 128),
            heartbeat_at TEXT NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_relay_leases(
            resource_kind TEXT NOT NULL CHECK(resource_kind IN ('host','session')),
            resource_id TEXT NOT NULL,
            node_id TEXT NOT NULL REFERENCES cloud_relay_nodes(node_id) ON DELETE CASCADE,
            fencing_token INTEGER NOT NULL CHECK(fencing_token>=1),
            expires_at TEXT NOT NULL,
            device_id TEXT REFERENCES cloud_remote_devices(id),
            PRIMARY KEY(resource_kind,resource_id)
        );
CREATE INDEX IF NOT EXISTS cloud_relay_leases_node_idx ON cloud_relay_leases(node_id);
CREATE TABLE IF NOT EXISTS cloud_relay_counters(
            name TEXT PRIMARY KEY,
            value INTEGER NOT NULL
        );
CREATE TABLE IF NOT EXISTS cloud_relay_frames(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_node TEXT NOT NULL CHECK(length(target_node) BETWEEN 1 AND 128),
            resource_kind TEXT NOT NULL CHECK(resource_kind IN ('host','session')),
            resource_id TEXT NOT NULL,
            payload TEXT NOT NULL CHECK(length(payload)<=131072),
            created_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_relay_frames_target_idx ON cloud_relay_frames(target_node,id);
CREATE TABLE IF NOT EXISTS cloud_remote_peer_endpoints(
            device_id TEXT PRIMARY KEY REFERENCES cloud_remote_devices(id),
            endpoint_id TEXT NOT NULL UNIQUE CHECK(length(endpoint_id)=64),
            addresses TEXT NOT NULL CHECK(json_type(addresses)='array' AND json_array_length(addresses)<=8),
            relay_urls TEXT NOT NULL CHECK(json_type(relay_urls)='array' AND json_array_length(relay_urls)<=4),
            revision INTEGER NOT NULL CHECK(revision>=1),
            expires_at TEXT NOT NULL,
            relay_authorized_until TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_remote_peer_endpoints_expiry_idx ON cloud_remote_peer_endpoints(expires_at);
CREATE TABLE IF NOT EXISTS cloud_remote_rtc_negotiations(
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES cloud_remote_sessions(id),
            host_device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            controller_endpoint TEXT NOT NULL CHECK(length(controller_endpoint)=64),
            host_endpoint TEXT NOT NULL CHECK(length(host_endpoint)=64),
            grant_revision INTEGER NOT NULL CHECK(grant_revision>0),
            controller_sequence INTEGER NOT NULL CHECK(controller_sequence BETWEEN 1 AND 65),
            host_sequence INTEGER NOT NULL DEFAULT 0 CHECK(host_sequence BETWEEN 0 AND 65),
            answered INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_remote_rtc_session_idx ON cloud_remote_rtc_negotiations(session_id);
CREATE INDEX IF NOT EXISTS cloud_remote_rtc_expiry_idx ON cloud_remote_rtc_negotiations(expires_at);
CREATE TABLE IF NOT EXISTS cloud_remote_relay_tunnels(
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES cloud_remote_sessions(id) ON DELETE CASCADE,
            host_device_id TEXT NOT NULL REFERENCES cloud_remote_devices(id),
            controller_endpoint TEXT NOT NULL CHECK(length(controller_endpoint)=64),
            host_endpoint TEXT NOT NULL CHECK(length(host_endpoint)=64),
            grant_revision INTEGER NOT NULL CHECK(grant_revision>0),
            host_node TEXT NOT NULL,
            controller_node TEXT NOT NULL,
            host_fencing INTEGER NOT NULL,
            controller_fencing INTEGER NOT NULL,
            controller_sequence INTEGER NOT NULL DEFAULT 0 CHECK(controller_sequence>=0),
            host_sequence INTEGER NOT NULL DEFAULT 0 CHECK(host_sequence>=0),
            answered INTEGER NOT NULL DEFAULT 0,
            closed INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
CREATE INDEX IF NOT EXISTS cloud_remote_relay_tunnels_session_idx ON cloud_remote_relay_tunnels(session_id);
CREATE INDEX IF NOT EXISTS cloud_remote_relay_tunnels_expiry_idx ON cloud_remote_relay_tunnels(expires_at);
CREATE TABLE IF NOT EXISTS cloud_library_digest_repairs(
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            old_sha256 TEXT NOT NULL CHECK (length(old_sha256)=64),
            normalized_sha256 TEXT NOT NULL CHECK (length(normalized_sha256)=64),
            operator TEXT NOT NULL CHECK (length(operator) BETWEEN 1 AND 200),
            repaired_at TEXT NOT NULL,
            CHECK (old_sha256 <> normalized_sha256)
        );
CREATE INDEX IF NOT EXISTS cloud_library_digest_repairs_document
         ON cloud_library_digest_repairs(document_id, revision, repaired_at);
CREATE TABLE IF NOT EXISTS cloud_user_api_keys(
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            label TEXT NOT NULL,
            key_hash TEXT NOT NULL UNIQUE,
            prefix TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_used_at TEXT,
            revoked_at TEXT
        );
CREATE INDEX IF NOT EXISTS cloud_user_api_keys_owner_idx ON cloud_user_api_keys(owner_user_id, revoked_at);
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
CREATE TABLE IF NOT EXISTS bun_throttle (scope TEXT PRIMARY KEY, started INTEGER NOT NULL, hits INTEGER NOT NULL);

//! Read-only account quota and usage information.

use super::{Session, SyncError};

use serde::Deserialize;

/// Effective ceilings of the account's plan, as the backend enforces them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanLimits {
    pub max_records: i64,
    pub max_bytes: i64,
    pub max_assets: i64,
    pub max_assets_bytes: i64,
    pub max_overlays: i64,
    pub max_overlay_bytes: i64,
    pub max_backups: i64,
    pub max_backup_bytes: i64,
}

/// What the account stores now, counted the same way the quota checks count it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsage {
    pub records: i64,
    pub record_bytes: i64,
    pub assets: i64,
    pub asset_bytes: i64,
    pub overlays: i64,
    pub overlay_bytes: i64,
    pub backups: i64,
    pub backup_bytes: i64,
}

/// The account's plan, its ceilings and its current usage.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPlan {
    pub plan: String,
    pub limits: PlanLimits,
    pub usage: PlanUsage,
}

impl Session {
    /// Read the caller's plan, limits and usage. Read-only: the plan is assigned
    /// by an operator and can never be changed from the client.
    pub async fn plan(&self) -> Result<AccountPlan, SyncError> {
        self.get("api/v1/native/plan", &[]).await
    }
}

#[cfg(test)]
mod plan_tests {
    use super::AccountPlan;

    /// The backend's `GET /api/v1/native/plan` shape. A renamed field must fail here.
    #[test]
    fn plan_response_decodes_limits_and_usage() {
        let body = r#"{
            "plan": "free",
            "limits": {"maxRecords": 1000, "maxBytes": 8388608, "maxChanges": 10000,
                       "maxChangeBytes": 16777216, "maxAssets": 200, "maxAssetsBytes": 33554432,
                       "maxOverlays": 50, "maxRevisionsPerOverlay": 100, "maxOverlayBytes": 16777216,
                       "maxBackups": 3, "maxBackupBytes": 16777216},
            "usage": {"records": 3, "recordBytes": 120, "assets": 1, "assetBytes": 5,
                      "overlays": 0, "overlayBytes": 0, "backups": 2, "backupBytes": 4096}
        }"#;
        let plan: AccountPlan = serde_json::from_str(body).unwrap();
        assert_eq!(plan.plan, "free");
        assert_eq!(plan.limits.max_assets_bytes, 33_554_432);
        assert_eq!(plan.usage.records, 3);
        assert_eq!(plan.usage.asset_bytes, 5);
        assert_eq!(plan.limits.max_backups, 3);
        assert_eq!(plan.limits.max_backup_bytes, 16_777_216);
        assert_eq!(plan.usage.backups, 2);
        assert_eq!(plan.usage.backup_bytes, 4096);
    }
}

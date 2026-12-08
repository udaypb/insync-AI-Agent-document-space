//! Canonical checkpoints are independent of delayed audit/history snapshots.
//! Single writer only. A failed/cancelled save fences the room until restart.
use crate::{RoomAuditState, RoomState};
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    ops::Deref,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::sync::{Mutex, RwLockReadGuard, RwLockWriteGuard};
use yrs::{updates::decoder::Decode, Doc, ReadTxn, StateVector, Transact, Update};

#[derive(Debug, Clone)]
pub struct StorageError;
impl IntoResponse for StorageError {
    fn into_response(self) -> Response {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"canonical_storage_unavailable"})),
        )
            .into_response()
    }
}

#[derive(Clone)]
pub enum SnapshotStore {
    Local(PathBuf),
    S3 {
        client: aws_sdk_s3::Client,
        bucket: String,
    },
    #[cfg(test)]
    Memory,
}

pub struct RoomPersistence {
    store: SnapshotStore,
    key: String,
    room_id: String,
    etag: Mutex<Option<String>>,
    unavailable: AtomicBool,
}

fn storage_error(error: impl std::fmt::Display) -> StorageError {
    eprintln!("canonical checkpoint operation failed: {error}");
    StorageError
}

impl SnapshotStore {
    pub async fn hydrate(
        &self,
        room_id: &str,
    ) -> Result<(Doc, RoomPersistence, RoomAuditState), StorageError> {
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            self.hydrate_inner(room_id),
        )
        .await
        .map_err(storage_error)?
    }
    async fn hydrate_inner(
        &self,
        room_id: &str,
    ) -> Result<(Doc, RoomPersistence, RoomAuditState), StorageError> {
        // The exact room ID is hashed, so IDs cannot traverse the local store/prefix.
        let key = format!(
            "canonical/{}.yjs-v1",
            format!("{:x}", Sha256::digest(room_id.as_bytes()))
        );
        let (bytes, etag) = match self {
            Self::Local(directory) => {
                // The store itself must exist; losing a mounted store is not a
                // missing document. main initializes it once at process startup.
                let metadata = tokio::fs::metadata(directory)
                    .await
                    .map_err(storage_error)?;
                if !metadata.is_dir() {
                    return Err(storage_error("checkpoint store is not a directory"));
                }
                match tokio::fs::read(directory.join(&key)).await {
                    Ok(bytes) => (Some(bytes), None),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => (None, None),
                    Err(error) => return Err(storage_error(error)),
                }
            }
            Self::S3 { client, bucket } => {
                match client.get_object().bucket(bucket).key(&key).send().await {
                    Ok(output) => {
                        let etag = output
                            .e_tag
                            .clone()
                            .ok_or_else(|| storage_error("missing S3 ETag"))?;
                        let bytes = output
                            .body
                            .collect()
                            .await
                            .map_err(storage_error)?
                            .into_bytes()
                            .to_vec();
                        (Some(bytes), Some(etag))
                    }
                    Err(error) if error.as_service_error().is_some_and(|e| e.is_no_such_key()) => {
                        (None, None)
                    }
                    Err(error) => return Err(storage_error(error)),
                }
            }
            #[cfg(test)]
            Self::Memory => (None, None),
        };
        let doc = Doc::new();
        let mut audit = RoomAuditState::default();
        if let Some(bytes) = bytes {
            let checkpoint = decode_checkpoint(&bytes)?;
            if checkpoint
                .room_id
                .as_deref()
                .is_some_and(|id| id != room_id)
            {
                return Err(storage_error("checkpoint room binding mismatch"));
            }
            let update = Update::decode_v1(&checkpoint.update).map_err(storage_error)?;
            doc.transact_mut().apply_update(update);
            audit = checkpoint.audit;
        }
        Ok((
            doc,
            RoomPersistence {
                store: self.clone(),
                key,
                room_id: room_id.to_string(),
                etag: Mutex::new(etag),
                unavailable: AtomicBool::new(false),
            },
            audit,
        ))
    }
}

impl RoomPersistence {
    fn available(&self) -> Result<(), StorageError> {
        if self.unavailable.load(Ordering::Acquire) {
            Err(StorageError)
        } else {
            Ok(())
        }
    }
    async fn save(&self, bytes: Vec<u8>, audit: &RoomAuditState) -> Result<(), StorageError> {
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            self.save_inner(encode_checkpoint_v2(&self.room_id, &bytes, audit)?),
        )
        .await
        .map_err(storage_error)?
    }
    async fn save_inner(&self, bytes: Vec<u8>) -> Result<(), StorageError> {
        match &self.store {
            SnapshotStore::Local(directory) => {
                let directory = directory.clone();
                let path = directory.join(&self.key);
                // All filesystem work stays in one blocking task. If the caller is
                // cancelled it may complete, but the room remains fenced.
                tokio::task::spawn_blocking(move || -> Result<(), StorageError> {
                    use std::io::Write;
                    if !std::fs::metadata(&directory)
                        .map_err(storage_error)?
                        .is_dir()
                    {
                        return Err(storage_error("checkpoint store is not a directory"));
                    }
                    let parent = path.parent().ok_or(StorageError)?;
                    std::fs::create_dir_all(parent).map_err(storage_error)?;
                    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
                    let result = (|| {
                        let mut file = std::fs::OpenOptions::new()
                            .write(true)
                            .create_new(true)
                            .open(&temporary)
                            .map_err(storage_error)?;
                        file.write_all(&bytes).map_err(storage_error)?;
                        file.sync_all().map_err(storage_error)?;
                        std::fs::rename(&temporary, &path).map_err(storage_error)?;
                        std::fs::File::open(parent)
                            .and_then(|dir| dir.sync_all())
                            .map_err(storage_error)?;
                        std::fs::File::open(directory)
                            .and_then(|dir| dir.sync_all())
                            .map_err(storage_error)?;
                        Ok(())
                    })();
                    let _ = std::fs::remove_file(&temporary);
                    result
                })
                .await
                .map_err(storage_error)??;
            }
            SnapshotStore::S3 { client, bucket } => {
                let mut etag = self.etag.lock().await;
                let request = client
                    .put_object()
                    .bucket(bucket)
                    .key(&self.key)
                    .content_type("application/octet-stream")
                    .body(bytes.into());
                // Compare-and-swap also prevents an old ambiguous request from
                // replacing a newer checkpoint after a writer restart.
                let request = if let Some(etag) = etag.as_ref() {
                    request.if_match(etag)
                } else {
                    request.if_none_match("*")
                };
                let output = request.send().await.map_err(storage_error)?;
                *etag = Some(
                    output
                        .e_tag
                        .ok_or_else(|| storage_error("missing S3 ETag after save"))?,
                );
            }
            #[cfg(test)]
            SnapshotStore::Memory => {}
        }
        Ok(())
    }
}

/// A mutation is staged without exposing unpersisted changes to any reader.
pub struct RoomWrite<'a> {
    room: &'a RoomState,
    canonical: RwLockWriteGuard<'a, Doc>,
    staged: Doc,
    before: Vec<u8>,
}
impl Deref for RoomWrite<'_> {
    type Target = Doc;
    fn deref(&self) -> &Doc {
        &self.staged
    }
}

impl RoomState {
    pub async fn read(&self) -> Result<RwLockReadGuard<'_, Doc>, StorageError> {
        let doc = self.doc.read().await;
        self.persistence.available()?;
        Ok(doc)
    }
    pub async fn write(&self) -> Result<RoomWrite<'_>, StorageError> {
        let canonical = self.doc.write().await;
        self.persistence.available()?;
        let before = canonical
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let staged = Doc::with_client_id(canonical.client_id());
        staged
            .transact_mut()
            .apply_update(Update::decode_v1(&before).map_err(storage_error)?);
        Ok(RoomWrite {
            room: self,
            canonical,
            staged,
            before,
        })
    }
}
impl RoomWrite<'_> {
    pub async fn commit(self) -> Result<(), StorageError> {
        self.commit_changes(None, None).await
    }
    pub async fn commit_with_audit(
        self,
        edit: crate::audit::AuditEdit,
    ) -> Result<(), StorageError> {
        self.commit_changes(Some(edit), None).await
    }
    pub async fn ack_audit(self, bucket_id: &str, version: u64) -> Result<(), StorageError> {
        self.commit_changes(None, Some((bucket_id, version))).await
    }
    async fn commit_changes(
        self,
        edit: Option<crate::audit::AuditEdit>,
        ack: Option<(&str, u64)>,
    ) -> Result<(), StorageError> {
        // Full-state encoding includes pending out-of-order structs and deletes.
        let bytes = self
            .staged
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let mut audit = self.room.audit.lock().await;
        let mut next_audit = audit.clone();
        let mut audit_changed = false;
        if let Some(edit) = edit {
            if edit.before != edit.after {
                next_audit.record(edit);
                audit_changed = true;
            }
        }
        if let Some((id, version)) = ack {
            if let Some(bucket) = next_audit.edit_buckets.get_mut(id) {
                if bucket.delivered_version < version && version <= bucket.version {
                    bucket.delivered_version = version;
                    audit_changed = true;
                }
            }
        }
        if bytes == self.before && !audit_changed {
            return Ok(());
        }
        let delta = self
            .staged
            .transact()
            .encode_state_as_update_v1(&self.canonical.transact().state_vector());
        self.room
            .persistence
            .unavailable
            .store(true, Ordering::Release);
        self.room
            .persistence
            .save(bytes.clone(), &next_audit)
            .await?;
        *audit = next_audit;
        self.canonical
            .transact_mut()
            .apply_update(Update::decode_v1(&bytes).map_err(storage_error)?);
        if bytes != self.before {
            let _ = self
                .room
                .tx
                .send(crate::sync::encode_sync_update_message(&delta));
        }
        self.room
            .persistence
            .unavailable
            .store(false, Ordering::Release);
        Ok(())
    }
}

#[cfg(test)]
impl RoomPersistence {
    pub fn memory() -> Self {
        Self {
            store: SnapshotStore::Memory,
            key: String::new(),
            room_id: String::new(),
            etag: Mutex::new(None),
            unavailable: AtomicBool::new(false),
        }
    }
}

const MAGIC: &[u8; 8] = b"INSYNC\0\x01";
const MAGIC_V2: &[u8; 8] = b"INSYNC\0\x02";
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    room_id: Option<String>,
    update: Vec<u8>,
    audit: RoomAuditState,
}
#[cfg(test)]
fn encode_checkpoint(update: &[u8]) -> Vec<u8> {
    let mut bytes = MAGIC.to_vec();
    bytes.extend_from_slice(&Sha256::digest(update));
    bytes.extend_from_slice(update);
    bytes
}
fn encode_checkpoint_v2(
    room_id: &str,
    update: &[u8],
    audit: &RoomAuditState,
) -> Result<Vec<u8>, StorageError> {
    let payload = serde_json::to_vec(&Checkpoint {
        room_id: Some(room_id.to_string()),
        update: update.to_vec(),
        audit: audit.clone(),
    })
    .map_err(storage_error)?;
    let mut bytes = MAGIC_V2.to_vec();
    bytes.extend_from_slice(&Sha256::digest(&payload));
    bytes.extend_from_slice(&payload);
    Ok(bytes)
}
fn decode_checkpoint(bytes: &[u8]) -> Result<Checkpoint, StorageError> {
    if bytes.len() < 40
        || (&bytes[..8] != MAGIC && &bytes[..8] != MAGIC_V2)
        || Sha256::digest(&bytes[40..]).as_slice() != &bytes[8..40]
    {
        return Err(storage_error(
            "invalid canonical checkpoint header/checksum",
        ));
    }
    if &bytes[..8] == MAGIC {
        Ok(Checkpoint {
            room_id: None,
            update: bytes[40..].to_vec(),
            audit: RoomAuditState::default(),
        })
    } else {
        let checkpoint: Checkpoint = serde_json::from_slice(&bytes[40..]).map_err(storage_error)?;
        if checkpoint.room_id.as_deref().is_none_or(str::is_empty)
            || checkpoint.audit.edit_buckets.iter().any(|(id, b)| {
                id != &b.bucket_id
                    || b.actor_id != b.identity.actor_id
                    || b.version == 0
                    || b.delivered_version > b.version
            })
        {
            return Err(storage_error("invalid checkpoint audit binding"));
        }
        Ok(checkpoint)
    }
}

impl SnapshotStore {
    /// Discovery reads only checkpoint objects, never audit snapshots. A bad
    /// object cannot suppress recovery of unrelated documents.
    pub async fn pending_room_ids(&self) -> Result<Vec<String>, StorageError> {
        let mut rooms = Vec::new();
        match self {
            Self::Local(directory) => {
                tokio::fs::metadata(directory)
                    .await
                    .map_err(storage_error)?;
                let mut entries = match tokio::fs::read_dir(directory.join("canonical")).await {
                    Ok(entries) => entries,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(rooms),
                    Err(e) => return Err(storage_error(e)),
                };
                while let Some(entry) = entries.next_entry().await.map_err(storage_error)? {
                    if entry.path().extension().and_then(|v| v.to_str()) == Some("yjs-v1") {
                        match tokio::fs::read(entry.path()).await {
                            Ok(bytes) => collect_pending_room(
                                &entry.file_name().to_string_lossy(),
                                &bytes,
                                &mut rooms,
                            ),
                            Err(e) => {
                                storage_error(e);
                            }
                        }
                    }
                }
            }
            Self::S3 { client, bucket } => {
                let mut token = None;
                loop {
                    let listing = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        client
                            .list_objects_v2()
                            .bucket(bucket)
                            .prefix("canonical/")
                            .set_continuation_token(token)
                            .send(),
                    )
                    .await
                    .map_err(storage_error)?
                    .map_err(storage_error)?;
                    for object in listing.contents() {
                        let Some(key) = object.key().filter(|key| key.ends_with(".yjs-v1")) else {
                            continue;
                        };
                        let result =
                            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                                let output = client
                                    .get_object()
                                    .bucket(bucket)
                                    .key(key)
                                    .send()
                                    .await
                                    .map_err(storage_error)?;
                                Ok::<_, StorageError>(
                                    output
                                        .body
                                        .collect()
                                        .await
                                        .map_err(storage_error)?
                                        .into_bytes(),
                                )
                            })
                            .await;
                        match result {
                            Ok(Ok(bytes)) => collect_pending_room(
                                key.trim_start_matches("canonical/"),
                                &bytes,
                                &mut rooms,
                            ),
                            Ok(Err(_)) => {}
                            Err(e) => {
                                storage_error(e);
                            }
                        }
                    }
                    if !listing.is_truncated().unwrap_or(false) {
                        break;
                    }
                    token = Some(
                        listing
                            .next_continuation_token()
                            .ok_or(StorageError)?
                            .to_string(),
                    );
                }
            }
            #[cfg(test)]
            Self::Memory => {}
        }
        Ok(rooms)
    }
}

fn collect_pending_room(key: &str, bytes: &[u8], rooms: &mut Vec<String>) {
    let Ok(checkpoint) = decode_checkpoint(bytes) else {
        return;
    };
    if let Some(id) = checkpoint.room_id {
        let expected = format!("{:x}.yjs-v1", Sha256::digest(id.as_bytes()));
        if key == expected
            && checkpoint
                .audit
                .edit_buckets
                .values()
                .any(|b| b.delivered_version < b.version)
        {
            rooms.push(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use yrs::{GetString, Text};

    struct TestDirectory(PathBuf);
    impl TestDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("insync-checkpoints-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn state(store: SnapshotStore) -> Arc<crate::AppState> {
        Arc::new(crate::AppState {
            snapshots: store,
            rooms: Mutex::new(Default::default()),
            mcp_sessions: Mutex::new(Default::default()),
            http: reqwest::Client::new(),
            api_url: String::new(),
            s3: None,
            bucket_name: None,
        })
    }
    async fn room(state: &Arc<crate::AppState>) -> Arc<RoomState> {
        crate::get_or_create_room(state, "insync-doc-recovery")
            .await
            .unwrap()
    }
    fn bytes(doc: &Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }
    fn text(doc: &Doc) -> String {
        doc.get_or_insert_text("test").get_string(&doc.transact())
    }
    async fn append(room: &RoomState, value: &str) -> Result<(), StorageError> {
        let staged = room.write().await?;
        {
            let text = staged.get_or_insert_text("test");
            let mut txn = staged.transact_mut();
            let len = text.len(&txn);
            text.insert(&mut txn, len, value);
        }
        staged.commit().await
    }

    #[tokio::test]
    async fn local_restart_preserves_identifiers_deletions_and_serialized_writes() {
        let dir = TestDirectory::new();
        let store = SnapshotStore::Local(dir.0.clone());
        let first = state(store.clone());
        let live = room(&first).await;
        let server_id = live.doc.read().await.client_id();
        let (a, b) = tokio::join!(append(&live, "A"), append(&live, "B"));
        a.unwrap();
        b.unwrap();
        let staged = live.write().await.unwrap();
        assert_eq!(staged.client_id(), server_id);
        staged
            .get_or_insert_text("test")
            .remove_range(&mut staged.transact_mut(), 0, 1);
        staged.commit().await.unwrap();
        let snapshot = bytes(&live.read().await.unwrap());
        assert_eq!(text(&live.read().await.unwrap()).len(), 1);
        drop(first);
        drop(live);
        let reopened = room(&state(store)).await;
        assert_eq!(bytes(&reopened.read().await.unwrap()), snapshot);
        append(&reopened, "C").await.unwrap();
        assert_eq!(text(&reopened.read().await.unwrap()).len(), 2);
    }

    #[tokio::test]
    async fn pending_structs_and_deletes_survive_restart_before_missing_dependency_arrives() {
        let dir = TestDirectory::new();
        let store = SnapshotStore::Local(dir.0.clone());
        let source = Doc::with_client_id(999);
        let value = source.get_or_insert_text("test");
        value.insert(&mut source.transact_mut(), 0, "A");
        let initial = bytes(&source);
        let initial_sv = source.transact().state_vector();
        value.insert(&mut source.transact_mut(), 1, "B");
        let first = source.transact().encode_state_as_update_v1(&initial_sv);
        let first_sv = source.transact().state_vector();
        value.insert(&mut source.transact_mut(), 2, "C");
        let second = source.transact().encode_state_as_update_v1(&first_sv);
        let second_sv = source.transact().state_vector();
        value.remove_range(&mut source.transact_mut(), 1, 1);
        let deletion = source.transact().encode_state_as_update_v1(&second_sv);
        let live = room(&state(store.clone())).await;
        let seeded = live.write().await.unwrap();
        seeded
            .transact_mut()
            .apply_update(Update::decode_v1(&initial).unwrap());
        seeded.commit().await.unwrap();
        let staged = live.write().await.unwrap();
        staged
            .transact_mut()
            .apply_update(Update::decode_v1(&second).unwrap());
        staged
            .transact_mut()
            .apply_update(Update::decode_v1(&deletion).unwrap());
        assert!(staged.transact().store().pending_update().is_some());
        assert!(staged.transact().store().pending_ds().is_some());
        staged.commit().await.unwrap();
        drop(live);
        let restored = room(&state(store)).await;
        let staged = restored.write().await.unwrap();
        assert!(staged.transact().store().pending_update().is_some());
        assert!(staged.transact().store().pending_ds().is_some());
        staged
            .transact_mut()
            .apply_update(Update::decode_v1(&first).unwrap());
        staged.commit().await.unwrap();
        assert_eq!(text(&restored.read().await.unwrap()), "AC");
        assert_eq!(bytes(&restored.read().await.unwrap()), bytes(&source));
    }

    #[tokio::test]
    async fn malformed_checkpoint_and_missing_store_fail_closed_and_hydration_can_retry() {
        let dir = TestDirectory::new();
        let store = SnapshotStore::Local(dir.0.clone());
        let live = room(&state(store.clone())).await;
        append(&live, "safe").await.unwrap();
        let path = dir.0.join(&live.persistence.key);
        let original = std::fs::read(&path).unwrap();
        let retry_state = state(store.clone());
        for invalid in [
            Vec::new(),
            vec![0, 0],
            original[..original.len() - 1].to_vec(),
        ] {
            std::fs::write(&path, invalid).unwrap();
            assert!(
                crate::get_or_create_room(&retry_state, "insync-doc-recovery")
                    .await
                    .is_err()
            );
        }
        std::fs::write(&path, original).unwrap();
        assert_eq!(
            text(&room(&retry_state).await.read().await.unwrap()),
            "safe"
        );
        assert!(SnapshotStore::Local(dir.0.join("missing-store"))
            .hydrate("document")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn failed_save_neither_changes_canonical_state_nor_broadcasts_and_fences_room() {
        let dir = TestDirectory::new();
        let live = room(&state(SnapshotStore::Local(dir.0.clone()))).await;
        append(&live, "safe").await.unwrap();
        let original = bytes(&live.read().await.unwrap());
        let mut updates = live.tx.subscribe();
        std::fs::rename(dir.0.join("canonical"), dir.0.join("saved")).unwrap();
        std::fs::write(dir.0.join("canonical"), "not a directory").unwrap();
        assert!(append(&live, "unsaved").await.is_err());
        assert_eq!(bytes(&*live.doc.read().await), original);
        assert!(updates.try_recv().is_err());
        assert!(live.read().await.is_err());
        assert!(live.write().await.is_err());
        std::fs::remove_file(dir.0.join("canonical")).unwrap();
        std::fs::rename(dir.0.join("saved"), dir.0.join("canonical")).unwrap();
        assert!(
            live.write().await.is_err(),
            "recovering the store must not silently unfence an ambiguous writer"
        );
        let reopened = room(&state(SnapshotStore::Local(dir.0.clone()))).await;
        assert_eq!(text(&reopened.read().await.unwrap()), "safe");
    }

    #[tokio::test]
    async fn store_disappearance_during_live_room_is_not_recreated_by_save() {
        let dir = TestDirectory::new();
        let live = room(&state(SnapshotStore::Local(dir.0.clone()))).await;
        std::fs::remove_dir(&dir.0).unwrap();
        assert!(append(&live, "must not acknowledge").await.is_err());
        assert!(!dir.0.exists());
        assert!(live.read().await.is_err());
    }

    #[derive(Default)]
    struct MockS3 {
        object: Mutex<Option<(Vec<u8>, String)>>,
        puts: std::sync::atomic::AtomicUsize,
        lists: std::sync::atomic::AtomicUsize,
        history: Mutex<std::collections::HashMap<String, Vec<u8>>>,
        fail_reads: AtomicBool,
        block_put: AtomicBool,
        put_started: tokio::sync::Notify,
        release_put: tokio::sync::Notify,
        put_finished: tokio::sync::Notify,
    }
    async fn mock_list(
        axum::extract::State(mock): axum::extract::State<Arc<MockS3>>,
        axum::extract::Query(query): axum::extract::Query<
            std::collections::HashMap<String, String>,
        >,
    ) -> Response {
        mock.lists.fetch_add(1, Ordering::SeqCst);
        assert_eq!(query.get("prefix").map(String::as_str), Some("canonical/"));
        let object = mock.object.lock().await;
        let id = object
            .as_ref()
            .and_then(|(bytes, _)| decode_checkpoint(bytes).ok())
            .and_then(|c| c.room_id)
            .unwrap();
        let second = query.get("continuation-token").map(String::as_str) == Some("next-page");
        let key = if second {
            format!("canonical/{:x}.yjs-v1", Sha256::digest(id.as_bytes()))
        } else {
            "canonical/copied.yjs-v1".into()
        };
        let continuation = if second {
            ""
        } else {
            "<NextContinuationToken>next-page</NextContinuationToken>"
        };
        ([("content-type", "application/xml")], format!("<ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><IsTruncated>{}</IsTruncated>{}<Contents><Key>{}</Key></Contents></ListBucketResult>", !second, continuation, key)).into_response()
    }
    async fn mock_get(axum::extract::State(mock): axum::extract::State<Arc<MockS3>>) -> Response {
        if mock.fail_reads.load(Ordering::SeqCst) {
            return StatusCode::FORBIDDEN.into_response();
        }
        match mock.object.lock().await.as_ref() {
            Some((body, etag)) => ([("etag", etag.clone())], body.clone()).into_response(),
            None => (
                StatusCode::NOT_FOUND,
                [("content-type", "application/xml")],
                "<Error><Code>NoSuchKey</Code></Error>",
            )
                .into_response(),
        }
    }
    async fn mock_put(
        axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
        axum::extract::State(mock): axum::extract::State<Arc<MockS3>>,
        headers: axum::http::HeaderMap,
        body: axum::body::Bytes,
    ) -> Response {
        // Remote object writes can outlive a disconnected HTTP caller.
        tokio::spawn(async move {
            mock.puts.fetch_add(1, Ordering::SeqCst);
            if mock.block_put.load(Ordering::SeqCst) {
                mock.put_started.notify_one();
                mock.release_put.notified().await;
            }
            if uri.path().contains("/snapshots/") {
                mock.history
                    .lock()
                    .await
                    .insert(uri.path().to_string(), body.to_vec());
                mock.put_finished.notify_one();
                return ([("etag", "history")], "").into_response();
            }
            let mut object = mock.object.lock().await;
            let allowed = match object.as_ref() {
                Some((_, etag)) => headers.get("if-match").is_some_and(|v| v == etag),
                None => headers.get("if-none-match").is_some_and(|v| v == "*"),
            };
            if !allowed {
                return (
                    StatusCode::PRECONDITION_FAILED,
                    [("content-type", "application/xml")],
                    "<Error><Code>PreconditionFailed</Code></Error>",
                )
                    .into_response();
            }
            let etag = format!("\"{:x}\"", Sha256::digest(&body));
            *object = Some((body.to_vec(), etag.clone()));
            mock.put_finished.notify_one();
            ([("etag", etag)], "").into_response()
        })
        .await
        .unwrap()
    }

    async fn mock_store() -> (SnapshotStore, Arc<MockS3>, tokio::task::JoinHandle<()>) {
        let mock = Arc::new(MockS3::default());
        let app = axum::Router::new()
            .route("/test", axum::routing::get(mock_list))
            .route("/test/", axum::routing::get(mock_list))
            .route("/*path", axum::routing::get(mock_get).put(mock_put))
            .with_state(mock.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let config = aws_sdk_s3::config::Builder::new()
            .behavior_version_latest()
            .region(aws_sdk_s3::config::Region::new("us-east-1"))
            .credentials_provider(aws_sdk_s3::config::Credentials::new(
                "test", "test", None, None, "test",
            ))
            .retry_config(aws_sdk_s3::config::retry::RetryConfig::disabled())
            .endpoint_url(format!("http://{address}"))
            .force_path_style(true)
            .build();
        (
            SnapshotStore::S3 {
                client: aws_sdk_s3::Client::from_conf(config),
                bucket: "test".into(),
            },
            mock,
            task,
        )
    }

    #[tokio::test]
    async fn s3_hydration_uses_cas_and_duplicate_updates_do_not_write() {
        let (store, mock, task) = mock_store().await;
        let first = room(&state(store.clone())).await;
        let stale = room(&state(store.clone())).await;
        append(&first, "one").await.unwrap();
        let staged = first.write().await.unwrap();
        let update = bytes(&staged);
        staged
            .transact_mut()
            .apply_update(Update::decode_v1(&update).unwrap());
        staged.commit().await.unwrap();
        assert_eq!(mock.puts.load(Ordering::SeqCst), 1);
        assert!(append(&stale, "stale").await.is_err());
        assert!(stale.read().await.is_err());
        let reopened = room(&state(store.clone())).await;
        assert_eq!(text(&reopened.read().await.unwrap()), "one");
        append(&reopened, "two").await.unwrap();
        assert_eq!(
            text(&room(&state(store)).await.read().await.unwrap()),
            "onetwo"
        );
        task.abort();
    }

    #[tokio::test]
    async fn s3_access_denial_is_not_empty_and_can_retry_without_poisoning_hydration() {
        let (store, mock, task) = mock_store().await;
        let app = state(store);
        mock.fail_reads.store(true, Ordering::SeqCst);
        assert!(crate::get_or_create_room(&app, "insync-doc-recovery")
            .await
            .is_err());
        mock.fail_reads.store(false, Ordering::SeqCst);
        let live = room(&app).await;
        assert_eq!(text(&live.read().await.unwrap()), "");
        task.abort();
    }

    #[tokio::test]
    async fn cancelled_s3_save_fences_room_even_if_store_completes_later() {
        let (store, mock, task) = mock_store().await;
        let live = room(&state(store.clone())).await;
        append(&live, "safe").await.unwrap();
        let mut updates = live.tx.subscribe();
        mock.put_finished.notified().await; // consume successful seed completion
        mock.block_put.store(true, Ordering::SeqCst);
        let writing = live.clone();
        let writer = tokio::spawn(async move { append(&writing, "uncertain").await });
        mock.put_started.notified().await;
        writer.abort();
        let _ = writer.await;
        assert!(live.read().await.is_err());
        assert!(live.write().await.is_err());
        assert_eq!(text(&*live.doc.read().await), "safe");
        assert!(updates.try_recv().is_err());
        mock.block_put.store(false, Ordering::SeqCst);
        mock.release_put.notify_one();
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            mock.put_finished.notified(),
        )
        .await
        .unwrap();
        assert!(live.read().await.is_err());
        let reopened = room(&state(store)).await;
        assert_eq!(text(&reopened.read().await.unwrap()), "safeuncertain");
        task.abort();
    }
    #[tokio::test]
    async fn socket_disconnect_finishes_in_flight_checkpoint_before_stopping_receive() {
        let (store, mock, server) = mock_store().await;
        let live = room(&state(store)).await;
        mock.block_put.store(true, Ordering::SeqCst);
        let (stop_receive, mut stopping) = tokio::sync::watch::channel(false);
        let writing = live.clone();
        let recv_task = tokio::spawn(async move {
            append(&writing, "durable despite disconnect")
                .await
                .unwrap();
            stopping.changed().await.unwrap();
        });
        mock.put_started.notified().await;
        let send_task = tokio::spawn(async {}); // outbound socket has closed
        let finish = tokio::spawn(crate::sync::finish_socket_tasks(
            send_task,
            recv_task,
            stop_receive,
        ));
        // The stop signal must not abort the in-flight PUT.
        tokio::task::yield_now().await;
        mock.release_put.notify_one();
        finish.await.unwrap();
        assert_eq!(
            text(&live.read().await.unwrap()),
            "durable despite disconnect"
        );
        mock.block_put.store(false, Ordering::SeqCst);
        append(&live, " and still writable").await.unwrap();
        server.abort();
    }
    #[tokio::test]
    async fn legacy_checkpoint_hydrates_then_upgrades_and_invalid_v2_fails_closed() {
        let dir = TestDirectory::new();
        let store = SnapshotStore::Local(dir.0.clone());
        let live = room(&state(store.clone())).await;
        append(&live, "legacy").await.unwrap();
        let path = dir.0.join(&live.persistence.key);
        let original = bytes(&live.read().await.unwrap());
        std::fs::write(&path, encode_checkpoint(&original)).unwrap();
        let restored = room(&state(store.clone())).await;
        assert!(restored.audit.lock().await.edit_buckets.is_empty());
        assert_eq!(bytes(&restored.read().await.unwrap()), original);
        append(&restored, " upgraded").await.unwrap();
        assert_eq!(&std::fs::read(&path).unwrap()[..8], MAGIC_V2);
        let malformed =
            serde_json::to_vec(&json!({"room_id":"insync-doc-recovery","update":original}))
                .unwrap();
        let mut invalid = MAGIC_V2.to_vec();
        invalid.extend_from_slice(&Sha256::digest(&malformed));
        invalid.extend_from_slice(&malformed);
        std::fs::write(&path, invalid).unwrap();
        assert!(
            store.hydrate("insync-doc-recovery").await.is_err(),
            "valid checksum cannot excuse missing outbox"
        );
        std::fs::write(
            &path,
            encode_checkpoint_v2("different-room", &original, &RoomAuditState::default()).unwrap(),
        )
        .unwrap();
        assert!(store.hydrate("insync-doc-recovery").await.is_err());
    }
    #[tokio::test]
    async fn s3_outbox_is_atomic_and_discovery_paginates_with_room_key_binding() {
        let (store, mock, server) = mock_store().await;
        let live = room(&state(store.clone())).await;
        let write = live.write().await.unwrap();
        write
            .get_or_insert_text("test")
            .insert(&mut write.transact_mut(), 0, "committed");
        write
            .commit_with_audit(crate::audit::AuditEdit {
                identity: crate::sync::SocketIdentity {
                    actor_id: "verified".into(),
                    display_name: "Verified".into(),
                    actor_type: "human".into(),
                    role: None,
                    can_write: true,
                    audit_actor: None,
                },
                editor_instance_id: "page".into(),
                before: "".into(),
                after: "committed".into(),
                snapshot: vec![],
            })
            .await
            .unwrap();
        assert_eq!(
            mock.puts.load(Ordering::SeqCst),
            1,
            "canonical state and outbox share one conditional PUT"
        );
        let (doc, _, audit) = store.hydrate("insync-doc-recovery").await.unwrap();
        assert_eq!(text(&doc), "committed");
        assert_eq!(
            audit
                .edit_buckets
                .values()
                .next()
                .unwrap()
                .identity
                .actor_id,
            "verified"
        );
        assert_eq!(
            store.pending_room_ids().await.unwrap(),
            vec!["insync-doc-recovery"]
        );
        assert_eq!(mock.lists.load(Ordering::SeqCst), 2);
        server.abort();
    }
    #[tokio::test]
    async fn stalled_history_upload_times_out_and_late_old_put_cannot_replace_new_version() {
        let (store, mock, server) = mock_store().await;
        let SnapshotStore::S3 { client, bucket } = store else {
            unreachable!()
        };
        let old_key = crate::audit::history_snapshot_key("doc", "event", 1);
        let new_key = crate::audit::history_snapshot_key("doc", "event", 2);
        mock.block_put.store(true, Ordering::SeqCst);
        let old_client = client.clone();
        let old_bucket = bucket.clone();
        let key = old_key.clone();
        let upload = tokio::spawn(async move {
            crate::sync::upload_snapshot(&old_client, &old_bucket, &key, vec![1]).await
        });
        mock.put_started.notified().await;
        assert!(
            !tokio::time::timeout(std::time::Duration::from_secs(4), upload)
                .await
                .unwrap()
                .unwrap()
        );
        mock.block_put.store(false, Ordering::SeqCst);
        assert!(crate::sync::upload_snapshot(&client, &bucket, &new_key, vec![2]).await);
        mock.release_put.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                if mock
                    .history
                    .lock()
                    .await
                    .contains_key(&format!("/test/{old_key}"))
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let history = mock.history.lock().await;
        assert_eq!(history[&format!("/test/{old_key}")], vec![1]);
        assert_eq!(history[&format!("/test/{new_key}")], vec![2]);
        server.abort();
    }
}

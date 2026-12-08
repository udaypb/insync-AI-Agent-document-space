//! The edit outbox lives in the same atomic checkpoint as canonical Yjs state.
//! It stores authenticated attribution, never browser or service credentials.
use crate::{patch, sync::SocketIdentity, AppState, RoomState};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize, Deserialize)]
pub struct EditBucketState {
    pub bucket_id: String,
    pub actor_id: String,
    pub editor_instance_id: String,
    pub identity: SocketIdentity,
    pub initial_markdown: String,
    pub latest_markdown: String,
    pub latest_snapshot: Vec<u8>,
    pub last_activity_at: u64,
    #[serde(skip)]
    pub activity_clock: Option<std::time::Instant>,
    pub version: u64,
    pub delivered_version: u64,
}

impl EditBucketState {
    fn age_millis(&self, now: u64) -> u64 {
        self.activity_clock
            .map(|clock| clock.elapsed().as_millis() as u64)
            .unwrap_or_else(|| now.saturating_sub(self.last_activity_at))
    }
    fn ready(&self) -> bool {
        self.delivered_version < self.version
            && self
                .activity_clock
                .is_none_or(|clock| clock.elapsed() >= crate::sync::audit_debounce_duration())
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct RoomAuditState {
    /// Keyed by stable bucket UUID; undelivered rotated buckets are retained.
    pub edit_buckets: HashMap<String, EditBucketState>,
}

pub struct AuditEdit {
    pub identity: SocketIdentity,
    pub editor_instance_id: String,
    pub before: String,
    pub after: String,
    pub snapshot: Vec<u8>,
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl RoomAuditState {
    pub fn record(&mut self, edit: AuditEdit) {
        if edit.before == edit.after {
            return;
        }
        let now = now_millis();
        self.edit_buckets.retain(|_, bucket| {
            bucket.delivered_version < bucket.version || bucket.age_millis(now) < 600_000
        });
        let active = self
            .edit_buckets
            .values_mut()
            .filter(|bucket| {
                bucket.actor_id == edit.identity.actor_id
                    && bucket.identity.actor_type == edit.identity.actor_type
                    && bucket.editor_instance_id == edit.editor_instance_id
                    && bucket.latest_markdown == edit.before
                    && bucket.age_millis(now) < 300_000
            })
            .max_by_key(|bucket| bucket.last_activity_at);
        if let Some(bucket) = active {
            bucket.latest_markdown = edit.after;
            bucket.latest_snapshot = edit.snapshot;
            bucket.last_activity_at = now;
            bucket.activity_clock = Some(std::time::Instant::now());
            bucket.version += 1;
            bucket.identity = edit.identity;
        } else {
            let bucket_id = uuid::Uuid::new_v4().to_string();
            self.edit_buckets.insert(
                bucket_id.clone(),
                EditBucketState {
                    bucket_id,
                    actor_id: edit.identity.actor_id.clone(),
                    identity: edit.identity,
                    editor_instance_id: edit.editor_instance_id,
                    initial_markdown: edit.before,
                    latest_markdown: edit.after,
                    latest_snapshot: edit.snapshot,
                    last_activity_at: now,
                    activity_clock: Some(std::time::Instant::now()),
                    version: 1,
                    delivered_version: 0,
                },
            );
        }
    }
}

/// Scan on startup and periodically after storage failures; no client reopen is needed.
pub async fn recover_pending_rooms(state: &Arc<AppState>) {
    match state.snapshots.pending_room_ids().await {
        Ok(ids) => {
            for id in ids {
                if crate::get_or_create_room(state, &id).await.is_err() {
                    eprintln!("pending audit room could not hydrate");
                }
            }
        }
        Err(_) => eprintln!("pending audit discovery failed; will retry"),
    }
}

pub fn start_delivery(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Discovery must not block the delivery of already loaded rooms when
        // storage listing is slow or unavailable. Both loops are cancelled with
        // this task, and there is only one delivery pass in flight.
        let scan = async {
            loop {
                recover_pending_rooms(&state).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        };
        let deliver = async {
            use futures::StreamExt;
            loop {
                let rooms: Vec<_> = state
                    .rooms
                    .lock()
                    .await
                    .iter()
                    .filter_map(|(id, cell)| cell.get().map(|room| (id.clone(), room.clone())))
                    .collect();
                futures::stream::iter(rooms)
                    .for_each_concurrent(8, |(id, room)| {
                        let state = state.clone();
                        async move {
                            deliver_room(&state, &id, &room).await;
                        }
                    })
                    .await;
                tokio::time::sleep(crate::sync::audit_debounce_duration()).await;
            }
        };
        tokio::join!(scan, deliver);
    })
}

pub(crate) fn history_snapshot_key(document_id: &str, event_id: &str, version: u64) -> String {
    format!("snapshots/{document_id}/{event_id}-v{version}.ysnap")
}

pub async fn deliver_room(state: &AppState, room_id: &str, room: &RoomState) {
    let Some(document_id) = room_id.strip_prefix("insync-doc-") else {
        return;
    };
    let pending: Vec<_> = {
        let audit = room.audit.lock().await;
        audit
            .edit_buckets
            .values()
            .filter(|b| b.ready())
            .cloned()
            .collect()
    };
    for bucket in pending {
        // A fenced room must never publish an ambiguously committed edit.
        if room.read().await.is_err() {
            return;
        }
        let diff = patch::calculate_patch(&bucket.initial_markdown, &bucket.latest_markdown);
        if diff.iter().any(|item| item.operation != "equal") {
            let summary = crate::sync::summarize_diff(&diff);
            let (section, offset, line) =
                crate::sync::locate_change(&bucket.latest_markdown, &diff);
            let event_id = crate::sync::post_edit_audit(
                &state.http,
                &state.api_url,
                document_id,
                &bucket.identity,
                Some(&summary),
                section,
                offset,
                line,
                &bucket.bucket_id,
                bucket.version,
                Some(&diff),
                Some("done"),
                None,
            )
            .await;
            let Some(event_id) = event_id else {
                continue;
            };
            if let (Some(s3), Some(name)) = (&state.s3, &state.bucket_name) {
                // A timed-out PUT may still complete remotely. Versioned keys
                // prevent an old upload from replacing a newer history snapshot.
                let key = history_snapshot_key(document_id, &event_id, bucket.version);
                if !crate::sync::upload_snapshot(s3, name, &key, bucket.latest_snapshot.clone())
                    .await
                {
                    continue;
                }
                if crate::sync::post_edit_audit(
                    &state.http,
                    &state.api_url,
                    document_id,
                    &bucket.identity,
                    None,
                    None,
                    None,
                    None,
                    &bucket.bucket_id,
                    bucket.version,
                    None,
                    None,
                    Some(&key),
                )
                .await
                .is_none()
                {
                    continue;
                }
            }
        }
        // A concurrent edit can advance this bucket. Ack only the delivered
        // version, retaining the new revision for the next debounce pass.
        if let Ok(write) = room.write().await {
            if write
                .ack_audit(&bucket.bucket_id, bucket.version)
                .await
                .is_err()
            {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistence::SnapshotStore;
    use tokio::sync::Mutex;
    use yrs::{ReadTxn, StateVector, Text, Transact};

    struct Directory(std::path::PathBuf);
    impl Directory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("insync-audit-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn state(dir: &Directory, api_url: String) -> Arc<AppState> {
        Arc::new(AppState {
            snapshots: SnapshotStore::Local(dir.0.clone()),
            rooms: Mutex::new(HashMap::new()),
            mcp_sessions: Mutex::new(HashMap::new()),
            http: reqwest::Client::new(),
            api_url,
            s3: None,
            bucket_name: None,
        })
    }
    fn edit(actor: &str, page: &str, before: &str, after: &str) -> AuditEdit {
        AuditEdit {
            identity: SocketIdentity {
                actor_id: actor.into(),
                actor_type: "human".into(),
                display_name: "Verified person".into(),
                role: Some("editor".into()),
                can_write: true,
                audit_actor: Some(
                    serde_json::json!({"actorType":"human","userId":actor,"displayName":"Verified person"}),
                ),
            },
            editor_instance_id: page.into(),
            before: before.into(),
            after: after.into(),
            snapshot: vec![],
        }
    }
    async fn commit(room: &RoomState, edit: AuditEdit) {
        let write = room.write().await.unwrap();
        let text = write.get_or_insert_text("test");
        let len = text.len(&write.transact());
        text.insert(&mut write.transact_mut(), len, &edit.after);
        write.commit_with_audit(edit).await.unwrap();
    }
    fn bytes(doc: &yrs::Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    #[tokio::test]
    async fn pre_debounce_restart_recovers_attribution_and_retries_ambiguous_delivery_without_reopen(
    ) {
        use axum::{http::StatusCode, routing::post, Json, Router};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        std::env::set_var("INTERNAL_SERVICE_TOKEN", "test-service-token");
        let attempts = Arc::new(AtomicUsize::new(0));
        let fail = Arc::new(AtomicBool::new(true));
        let events = Arc::new(Mutex::new(HashMap::<String, serde_json::Value>::new()));
        let handler_attempts = attempts.clone();
        let handler_fail = fail.clone();
        let handler_events = events.clone();
        let app = Router::new().route(
            "/internal/documents/:id/edit-event",
            post(move |Json(event): Json<serde_json::Value>| {
                let attempts = handler_attempts.clone();
                let fail = handler_fail.clone();
                let events = handler_events.clone();
                async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    events
                        .lock()
                        .await
                        .insert(event["bucketId"].as_str().unwrap().into(), event);
                    // Simulates a durable API upsert whose response is lost.
                    (
                        if fail.load(Ordering::SeqCst) {
                            StatusCode::SERVICE_UNAVAILABLE
                        } else {
                            StatusCode::OK
                        },
                        Json(serde_json::json!({"eventId":"stable-event"})),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let dir = Directory::new();
        let first = state(&dir, url.clone());
        let live = crate::get_or_create_room(&first, "insync-doc-crash")
            .await
            .unwrap();
        let mut updates = live.tx.subscribe();
        commit(&live, edit("user-verified", "page-a", "before", "after")).await;
        assert!(updates.try_recv().is_ok());
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            0,
            "no debounce flush occurred"
        );
        let canonical = bytes(&live.read().await.unwrap());
        let old = live
            .audit
            .lock()
            .await
            .edit_buckets
            .values()
            .next()
            .unwrap()
            .clone();
        drop(live);
        drop(first);

        let restarted = state(&dir, url.clone());
        recover_pending_rooms(&restarted).await;
        let room = restarted
            .rooms
            .lock()
            .await
            .get("insync-doc-crash")
            .unwrap()
            .get()
            .unwrap()
            .clone();
        assert_eq!(bytes(&room.read().await.unwrap()), canonical);
        let recovered = room.audit.lock().await.edit_buckets[&old.bucket_id].clone();
        assert!(recovered.activity_clock.is_none());
        assert_eq!(recovered.identity.audit_actor, old.identity.audit_actor);
        deliver_room(&restarted, "insync-doc-crash", &room).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        assert_eq!(
            room.audit.lock().await.edit_buckets[&old.bucket_id].delivered_version,
            0
        );
        // Another process restart must still replay the same stable identifier.
        drop(room);
        drop(restarted);
        fail.store(false, Ordering::SeqCst);
        let third = state(&dir, url.clone());
        recover_pending_rooms(&third).await;
        let room = third
            .rooms
            .lock()
            .await
            .get("insync-doc-crash")
            .unwrap()
            .get()
            .unwrap()
            .clone();
        let mut broadcasts = room.tx.subscribe();
        deliver_room(&third, "insync-doc-crash", &room).await;
        assert!(
            broadcasts.try_recv().is_err(),
            "ack must not broadcast a phantom document edit"
        );
        assert_eq!(events.lock().await.len(), 1);
        let event = events.lock().await[&old.bucket_id].clone();
        assert_eq!(event["bucketVersion"], 1);
        assert_eq!(event["actorId"], "user-verified");
        assert_eq!(event["actor"], old.identity.audit_actor.unwrap());
        assert_eq!(event["sessionId"], old.bucket_id);
        assert!(event["diff"].to_string().contains("before"));
        assert!(event["diff"].to_string().contains("after"));
        assert_eq!(bytes(&room.read().await.unwrap()), canonical);
        assert!(third.snapshots.pending_room_ids().await.unwrap().is_empty());
        let (restored, _, audit) = third.snapshots.hydrate("insync-doc-crash").await.unwrap();
        assert_eq!(bytes(&restored), canonical);
        assert_eq!(audit.edit_buckets[&old.bucket_id].delivered_version, 1);
        for entry in std::fs::read_dir(dir.0.join("canonical")).unwrap() {
            let bytes = std::fs::read(entry.unwrap().path()).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("test-service-token"));
        }
        server.abort();
    }

    #[tokio::test]
    async fn ack_of_older_revision_preserves_new_pending_edit_and_duplicate_updates_add_nothing() {
        let dir = Directory::new();
        let state = state(&dir, String::new());
        let room = crate::get_or_create_room(&state, "insync-doc-race")
            .await
            .unwrap();
        commit(&room, edit("person", "page", "a", "b")).await;
        let id = room
            .audit
            .lock()
            .await
            .edit_buckets
            .keys()
            .next()
            .unwrap()
            .clone();
        // Revision one has been sent, then another committed edit races its ack.
        commit(&room, edit("person", "page", "b", "c")).await;
        room.write().await.unwrap().ack_audit(&id, 1).await.unwrap();
        let (_, _, audit) = state.snapshots.hydrate("insync-doc-race").await.unwrap();
        let bucket = &audit.edit_buckets[&id];
        assert_eq!((bucket.version, bucket.delivered_version), (2, 1));
        assert_eq!(
            (&*bucket.initial_markdown, &*bucket.latest_markdown),
            ("a", "c")
        );
        room.write()
            .await
            .unwrap()
            .commit_with_audit(edit("person", "page", "c", "c"))
            .await
            .unwrap();
        assert_eq!(room.audit.lock().await.edit_buckets[&id].version, 2);
    }

    #[test]
    fn buckets_isolate_actors_pages_and_keep_rotated_undelivered_edits() {
        let mut audit = RoomAuditState::default();
        audit.record(edit("a", "page", "a", "b"));
        let old_id = audit.edit_buckets.keys().next().unwrap().clone();
        audit
            .edit_buckets
            .get_mut(&old_id)
            .unwrap()
            .last_activity_at = now_millis() - 300_001;
        audit.edit_buckets.get_mut(&old_id).unwrap().activity_clock = None;
        audit.record(edit("a", "page", "b", "c"));
        audit.record(edit("b", "page", "c", "d"));
        audit.record(edit("a", "other-page", "d", "e"));
        assert_eq!(audit.edit_buckets.len(), 4);
        assert_eq!(audit.edit_buckets[&old_id].latest_markdown, "b");
        assert!(audit.edit_buckets.values().all(|b| b.version == 1));
    }

    #[test]
    fn interleaved_agent_edits_keep_separate_operation_buckets() {
        let mut audit = RoomAuditState::default();
        audit.record(edit("agent-a", "page", "one", "two"));
        audit.record(edit("agent-b", "page", "two", "three"));
        audit.record(edit("agent-a", "page", "three", "four"));
        assert_eq!(audit.edit_buckets.len(), 3);
        assert!(audit.edit_buckets.values().any(|bucket| bucket.actor_id == "agent-a" && bucket.initial_markdown == "three" && bucket.latest_markdown == "four"));
    }

    #[tokio::test]
    async fn pending_discovery_ignores_corrupt_and_misbound_files_but_room_hydration_fails_closed()
    {
        let dir = Directory::new();
        let state = state(&dir, String::new());
        let room = crate::get_or_create_room(&state, "insync-doc-good")
            .await
            .unwrap();
        commit(&room, edit("a", "page", "a", "b")).await;
        let path = std::fs::read_dir(dir.0.join("canonical"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        std::fs::copy(&path, dir.0.join("canonical/copied.yjs-v1")).unwrap();
        std::fs::write(dir.0.join("canonical/corrupt.yjs-v1"), "broken").unwrap();
        assert_eq!(
            state.snapshots.pending_room_ids().await.unwrap(),
            vec!["insync-doc-good"]
        );
        std::fs::write(path, "broken").unwrap();
        assert!(state.snapshots.hydrate("insync-doc-good").await.is_err());
    }
    #[test]
    fn backward_wall_clock_does_not_delay_live_or_recovered_audit() {
        let mut audit = RoomAuditState::default();
        audit.record(edit("a", "page", "a", "b"));
        let bucket = audit.edit_buckets.values_mut().next().unwrap();
        bucket.last_activity_at = u64::MAX;
        bucket.activity_clock = Some(std::time::Instant::now() - Duration::from_secs(6));
        assert!(bucket.ready());
        assert!(bucket.age_millis(now_millis()) >= 6000);
        bucket.activity_clock = None;
        assert!(
            bucket.ready(),
            "restored pending audit must be ready regardless of epoch time"
        );
    }

    #[tokio::test]
    async fn failed_atomic_checkpoint_keeps_both_document_and_audit_unpublished() {
        let dir = Directory::new();
        let state = state(&dir, String::new());
        let room = crate::get_or_create_room(&state, "insync-doc-failure")
            .await
            .unwrap();
        commit(&room, edit("a", "page", "a", "b")).await;
        let original = bytes(&room.read().await.unwrap());
        let id = room
            .audit
            .lock()
            .await
            .edit_buckets
            .keys()
            .next()
            .unwrap()
            .clone();
        let mut updates = room.tx.subscribe();
        std::fs::rename(dir.0.join("canonical"), dir.0.join("saved")).unwrap();
        std::fs::write(dir.0.join("canonical"), "not a directory").unwrap();
        let write = room.write().await.unwrap();
        write
            .get_or_insert_text("test")
            .insert(&mut write.transact_mut(), 0, "uncommitted");
        assert!(write
            .commit_with_audit(edit("a", "page", "b", "uncommitted"))
            .await
            .is_err());
        assert_eq!(bytes(&*room.doc.read().await), original);
        assert_eq!(room.audit.lock().await.edit_buckets[&id].version, 1);
        assert!(updates.try_recv().is_err());
        assert!(room.read().await.is_err());
        std::fs::remove_file(dir.0.join("canonical")).unwrap();
        std::fs::rename(dir.0.join("saved"), dir.0.join("canonical")).unwrap();
        let (doc, _, audit) = state.snapshots.hydrate("insync-doc-failure").await.unwrap();
        assert_eq!(bytes(&doc), original);
        assert_eq!(audit.edit_buckets[&id].version, 1);
    }
}

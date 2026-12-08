//! Exercise the production WebSocket handler with a deterministic slow auth
//! response, rather than relying on operating-system socket buffer sizes.
use super::*;
use axum::{http::StatusCode, routing::get, Json, Router};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message as ClientMessage};
use yrs::{Doc, XmlElementPrelim, XmlFragment, XmlTextPrelim};

type Client =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Fixture {
    room: Arc<RoomState>,
    client: Client,
    mirror: Doc,
    status: Arc<Mutex<StatusCode>>,
    calls: mpsc::UnboundedReceiver<usize>,
    releases: HashMap<usize, oneshot::Sender<()>>,
    servers: Vec<tokio::task::JoinHandle<()>>,
    directory: Option<std::path::PathBuf>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for server in &self.servers {
            server.abort();
        }
        if let Some(directory) = &self.directory {
            let _ = std::fs::remove_dir_all(directory);
        }
    }
}

impl Fixture {
    async fn new(local_store: bool) -> Self {
        let count = Arc::new(AtomicUsize::new(0));
        let status = Arc::new(Mutex::new(StatusCode::OK));
        let (calls_tx, calls) = mpsc::unbounded_channel();
        let mut releases = HashMap::new();
        let mut gates = HashMap::new();
        // Calls 1-3 authenticate and release the two initial frames. Call 4
        // stalls one ordinary broadcast; call 5 is the catch-up authorization.
        for call in [4, 5] {
            let (send, receive) = oneshot::channel();
            releases.insert(call, send);
            gates.insert(call, receive);
        }
        let gates = Arc::new(Mutex::new(gates));
        let auth_status = status.clone();
        let auth = Router::new().route(
            "/internal/validate-token",
            get(move || {
                let count = count.clone();
                let gates = gates.clone();
                let calls = calls_tx.clone();
                let status = auth_status.clone();
                async move {
                    let call = count.fetch_add(1, Ordering::SeqCst) + 1;
                    let gate = gates.lock().await.remove(&call);
                    calls.send(call).unwrap();
                    if let Some(gate) = gate {
                        let _ = gate.await;
                    }
                    (
                        *status.lock().await,
                        Json(serde_json::json!({
                            "userId": "reader", "actorType": "human",
                            "canRead": true, "canWrite": false
                        })),
                    )
                }
            }),
        );
        let auth_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", auth_listener.local_addr().unwrap());
        let directory = local_store.then(|| {
            let path = std::env::temp_dir().join(format!("insync-lag-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            path
        });
        let state = Arc::new(crate::AppState {
            snapshots: directory
                .clone()
                .map(crate::persistence::SnapshotStore::Local)
                .unwrap_or(crate::persistence::SnapshotStore::Memory),
            rooms: Mutex::new(HashMap::new()),
            mcp_sessions: Mutex::new(HashMap::new()),
            http: reqwest::Client::new(),
            api_url,
            s3: None,
            bucket_name: None,
        });
        let room = crate::get_or_create_room(&state, "insync-doc-lag")
            .await
            .unwrap();
        append(&room, "baseline").await;
        let app = Router::new()
            .route("/ws/:room", get(crate::ws_handler))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/insync-doc-lag", listener.local_addr().unwrap());
        let servers = vec![
            tokio::spawn(async move { axum::serve(auth_listener, auth).await.unwrap() }),
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
        ];
        let (mut client, _) = connect_async(url).await.unwrap();
        client
            .send(ClientMessage::Text(
                serde_json::json!({
                    "type": "auth", "token": "reader-token", "editorInstanceId": "slow-reader"
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let mut fixture = Self {
            room,
            client,
            mirror: Doc::new(),
            status,
            calls,
            releases,
            servers,
            directory,
        };
        fixture.receive_update().await;
        let step1 = fixture.next().await.expect("initial sync step 1").unwrap();
        assert!(matches!(step1, ClientMessage::Binary(bytes) if bytes[..2] == [0, 0]));
        fixture
    }

    async fn next(
        &mut self,
    ) -> Option<Result<ClientMessage, tokio_tungstenite::tungstenite::Error>> {
        tokio::time::timeout(std::time::Duration::from_secs(3), self.client.next())
            .await
            .expect("socket response timed out")
    }

    async fn receive_update(&mut self) -> Vec<u8> {
        let message = self
            .next()
            .await
            .expect("socket closed before catch-up")
            .expect("socket read failed");
        let ClientMessage::Binary(bytes) = message else {
            panic!("expected CRDT update: {message:?}")
        };
        assert_eq!(&bytes[..2], &[0, 2]);
        self.mirror
            .transact_mut()
            .apply_update(Update::decode_v1(sync_payload(&bytes).unwrap()).unwrap());
        bytes
    }

    async fn wait_call(&mut self, expected: usize) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if self.calls.recv().await.unwrap() == expected {
                    break;
                }
            }
        })
        .await
        .expect("authorization gate was not reached");
    }

    fn release(&mut self, call: usize) {
        self.releases.remove(&call).unwrap().send(()).unwrap();
    }

    async fn lag(&mut self) {
        append(&self.room, "trigger").await;
        self.wait_call(4).await;
        // Tokio rounds the configured 100-slot broadcast capacity up to 128.
        for index in 0..160 {
            append(&self.room, &format!("missed-{index}")).await;
        }
        // Include a deletion missed by the reader, not only inserts.
        let doc = self.room.write().await.unwrap();
        doc.get_or_insert_xml_fragment("default")
            .remove_range(&mut doc.transact_mut(), 0, 1);
        doc.commit().await.unwrap();
        self.release(4);
        self.receive_update().await; // The already-dequeued trigger frame.
    }

    async fn assert_closed_without_state(&mut self) {
        match self.next().await {
            None | Some(Err(_)) | Some(Ok(ClientMessage::Close(_))) => {}
            other => panic!("failed read authorization disclosed state: {other:?}"),
        }
    }

    async fn assert_converged(&self) {
        let canonical = self.room.read().await.unwrap();
        assert_eq!(project_markdown(&self.mirror), project_markdown(&canonical));
        assert_eq!(
            self.mirror.transact().state_vector(),
            canonical.transact().state_vector()
        );
    }
}

async fn append(room: &RoomState, value: &str) {
    let doc = room.write().await.unwrap();
    {
        let xml = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        let paragraph = xml.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new(value));
    }
    doc.commit().await.unwrap();
}

#[tokio::test]
async fn slow_socket_catches_up_and_keeps_receiving_committed_updates() {
    let mut fixture = Fixture::new(false).await;
    // A separate local replica has an edit it has not yet sent. Recovery must
    // merge with that edit rather than replace its document, even on replay.
    let local = Doc::new();
    local.transact_mut().apply_update(
        Update::decode_v1(
            &fixture
                .mirror
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .unwrap(),
    );
    {
        let xml = local.get_or_insert_xml_fragment("default");
        let mut txn = local.transact_mut();
        let paragraph = xml.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("unsent-local-edit"));
    }
    fixture.lag().await;
    fixture.wait_call(5).await;
    // This edit lands after the recovery snapshot, while its auth check waits.
    append(&fixture.room, "during-catch-up").await;
    fixture.release(5);
    let recovery = fixture.receive_update().await;
    assert!(!project_markdown(&fixture.mirror).contains("baseline"));
    assert!(project_markdown(&fixture.mirror).contains("missed-159"));
    assert!(!project_markdown(&fixture.mirror).contains("during-catch-up"));
    for _ in 0..2 {
        local
            .transact_mut()
            .apply_update(Update::decode_v1(sync_payload(&recovery).unwrap()).unwrap());
        let markdown = project_markdown(&local);
        assert_eq!(markdown.matches("unsent-local-edit").count(), 1);
        assert_eq!(markdown.matches("missed-159").count(), 1);
        assert!(!markdown.contains("baseline"));
    }
    fixture.receive_update().await;
    fixture.assert_converged().await;
    append(&fixture.room, "next-live-update").await;
    fixture.receive_update().await;
    fixture.assert_converged().await;
    fixture.client.close(None).await.unwrap();
}

#[tokio::test]
async fn slow_socket_catch_up_rechecks_access_and_fails_closed() {
    for status in [StatusCode::FORBIDDEN, StatusCode::SERVICE_UNAVAILABLE] {
        let mut fixture = Fixture::new(false).await;
        fixture.lag().await;
        fixture.wait_call(5).await;
        *fixture.status.lock().await = status;
        fixture.release(5);
        fixture.assert_closed_without_state().await;
        assert!(!project_markdown(&fixture.mirror).contains("missed-159"));
    }
}

#[tokio::test]
async fn slow_socket_catch_up_does_not_read_a_fenced_room() {
    let mut fixture = Fixture::new(true).await;
    append(&fixture.room, "trigger").await;
    fixture.wait_call(4).await;
    // Awareness can overrun the same channel without requiring disk writes.
    for _ in 0..160 {
        fixture.room.tx.send(vec![1, 0]).unwrap();
    }
    std::fs::remove_dir_all(fixture.directory.as_ref().unwrap()).unwrap();
    let doc = fixture.room.write().await.unwrap();
    doc.get_or_insert_xml_fragment("default")
        .remove_range(&mut doc.transact_mut(), 0, 1);
    assert!(doc.commit().await.is_err());
    fixture.release(4);
    fixture.receive_update().await;
    fixture.assert_closed_without_state().await;
}

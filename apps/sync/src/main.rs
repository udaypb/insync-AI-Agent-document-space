mod audit;
mod blocks;
mod diff;
mod document_gateway;
mod mcp;
mod patch;
mod persistence;
mod pm_transaction_compiler;
mod sync;
mod yjs_projection;

use axum::{
    extract::{ws::WebSocketUpgrade, State},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::{collections::HashMap, net::SocketAddr, sync::Arc};
use yrs::Doc;

use tokio::sync::{broadcast, mpsc, Mutex as TokioMutex, RwLock};

pub type SessionId = String;
pub type ClientSender = mpsc::Sender<Result<axum::response::sse::Event, std::convert::Infallible>>;

pub use audit::{EditBucketState, RoomAuditState};

pub struct RoomState {
    pub persistence: persistence::RoomPersistence,
    pub doc: Arc<RwLock<Doc>>,
    pub tx: broadcast::Sender<Vec<u8>>,
    pub audit: TokioMutex<RoomAuditState>,
}

pub struct AppState {
    pub snapshots: persistence::SnapshotStore,
    pub rooms: TokioMutex<HashMap<String, Arc<tokio::sync::OnceCell<Arc<RoomState>>>>>,
    pub mcp_sessions: TokioMutex<HashMap<SessionId, ClientSender>>,
    pub http: reqwest::Client,
    pub api_url: String,
    pub s3: Option<aws_sdk_s3::Client>,
    pub bucket_name: Option<String>,
}

async fn get_or_create_room(
    state: &Arc<AppState>,
    room_id: &str,
) -> Result<Arc<RoomState>, persistence::StorageError> {
    let cell = {
        let mut rooms = state.rooms.lock().await;
        rooms.entry(room_id.to_string()).or_default().clone()
    };
    cell.get_or_try_init(|| async {
        let (doc, persistence, audit) = state.snapshots.hydrate(room_id).await?;
        let (tx, _rx) = broadcast::channel(100);
        Ok(Arc::new(RoomState {
            doc: Arc::new(RwLock::new(doc)),
            tx,
            persistence,
            audit: TokioMutex::new(audit),
        }))
    })
    .await
    .cloned()
}

#[tokio::main]
async fn main() {
    let api_url = std::env::var("API_URL").unwrap_or_else(|_| "http://localhost:4000".to_string());
    let bucket_name = std::env::var("BUCKET_NAME")
        .ok()
        .filter(|name| !name.trim().is_empty());

    // Only initialise S3 client when a bucket is configured
    let s3 = if bucket_name.is_some() {
        let config = aws_config::load_from_env().await;
        Some(aws_sdk_s3::Client::new(&config))
    } else {
        eprintln!("BUCKET_NAME not set — canonical checkpoints use local storage");
        None
    };

    let snapshots = if let (Some(client), Some(bucket)) = (&s3, &bucket_name) {
        persistence::SnapshotStore::S3 {
            client: client.clone(),
            bucket: bucket.clone(),
        }
    } else {
        let directory = std::path::PathBuf::from(
            std::env::var("INSYNC_SYNC_SNAPSHOT_DIR").unwrap_or_else(|_| ".insync-sync".into()),
        );
        std::fs::create_dir_all(&directory)
            .expect("cannot initialize canonical checkpoint directory");
        persistence::SnapshotStore::Local(directory)
    };
    let app_state = Arc::new(AppState {
        snapshots,
        rooms: TokioMutex::new(HashMap::new()),
        mcp_sessions: TokioMutex::new(HashMap::new()),
        http: reqwest::Client::new(),
        api_url,
        s3,
        bucket_name,
    });

    audit::start_delivery(app_state.clone());

    let app = Router::new()
        .route("/health", get(health_handler))
        .route(
            "/documents/:document_id/markdown",
            get(document_gateway::read_markdown_handler),
        )
        .route(
            "/documents/:document_id/apply-markdown-proposal",
            post(document_gateway::apply_markdown_proposal_handler),
        )
        .route(
            "/documents/:document_id/blocks",
            get(blocks::read_blocks_handler).post(blocks::append_block_handler),
        )
        .route(
            "/documents/:document_id/blocks/:block_index",
            axum::routing::put(blocks::edit_block_handler),
        )
        .route(
            "/documents/:document_id/blocks/by-id/:block_id",
            axum::routing::put(blocks::edit_block_by_id_handler),
        )
        .route("/documents/:document_id/diff", get(diff::diff_handler))
        .route("/ws", get(ws_handler_default))
        .route("/ws/:room", get(ws_handler))
        .route("/:room", get(ws_handler));

    let app = if std::env::var("INSYNC_ENABLE_LEGACY_SYNC_MCP").as_deref() == Ok("true") {
        eprintln!("warning: legacy unauthenticated sync MCP endpoints are enabled");
        app.route("/mcp/sse", get(mcp::sse_handler))
            .route("/mcp/message", axum::routing::post(mcp::message_handler))
    } else {
        app
    }
    .with_state(app_state);

    let port = std::env::var("PORT").unwrap_or_else(|_| "4001".to_string());
    let addr = format!("0.0.0.0:{}", port).parse::<SocketAddr>().unwrap();

    println!("insync sync listening on {} (rust/yrs)", port);

    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn health_handler() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "service": "sync",
        "runtime": "rust",
        "crdt": "yjs-target"
    }))
}

async fn ws_handler_default(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let room_id = "default".to_string();
    ws.on_upgrade(move |socket| sync::handle_socket(socket, state, room_id))
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    axum::extract::Path(room): axum::extract::Path<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| sync::handle_socket(socket, state, room))
}

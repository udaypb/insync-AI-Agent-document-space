mod compactor;

use axum::{
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde_json::json;
use std::net::SocketAddr;

#[tokio::main]
async fn main() {
    // In a real application, we would initialize a connection to a queue (like SQS or Redis)
    // and spawn a background task to poll and process compaction tasks.
    // For this MVP, we simply host the health check server.
    
    // tokio::spawn(async {
    //     compactor::run_compaction_loop().await;
    // });

    let app = Router::new().route("/health", get(health_handler));

    let port = std::env::var("PORT").unwrap_or_else(|_| "4003".to_string());
    let addr = format!("0.0.0.0:{}", port).parse::<SocketAddr>().unwrap();
    
    println!("insync worker listening on {} (rust)", port);
    
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn health_handler() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "service": "worker",
        "runtime": "rust",
        "status": "idle"
    }))
}

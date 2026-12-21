#![cfg_attr(windows, windows_subsystem = "windows")]
mod desktop;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const LEASE: Duration = Duration::from_secs(45);
const MAX_VIEWERS: usize = 4;
const MAX_ROOMS: usize = 64;
const MAX_SIGNALS: usize = 96;

#[derive(Clone)]
struct App {
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    ice_servers: Value,
}

struct Room {
    host: String,
    seen: Instant,
    viewers: HashMap<String, Viewer>,
}

struct Viewer {
    key: String,
    seen: Instant,
    to_host: Vec<Value>,
    to_viewer: Vec<Value>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Message {
    id: String,
    key: String,
    generation: String,
    offsets: HashMap<String, usize>,
    signal: Value,
}

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn failure(status: StatusCode, message: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": message })))
}

fn token() -> Result<String, (StatusCode, Json<Value>)> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes)
        .map_err(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Falha ao criar a sala."))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

async fn api(
    State(app): State<App>,
    Path(action): Path<String>,
    body: Result<Json<Message>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let Json(body) =
        body.map_err(|e| failure(e.status(), "Mensagem inválida ou grande demais."))?;
    let mut rooms = app.rooms.lock().expect("lock das salas");
    let now = Instant::now();
    if action == "create" {
        if rooms.len() >= MAX_ROOMS {
            return Err(failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "Servidor cheio. Tente novamente em instantes.",
            ));
        }
        let id = token()?;
        let key = token()?;
        rooms.insert(
            id.clone(),
            Room {
                host: key.clone(),
                seen: now,
                viewers: HashMap::new(),
            },
        );
        return Ok(Json(
            json!({ "id": id, "key": key, "iceServers": app.ice_servers }),
        ));
    }
    let room = rooms
        .get_mut(&body.id)
        .filter(|room| now.duration_since(room.seen) < LEASE)
        .ok_or_else(|| {
            failure(
                StatusCode::NOT_FOUND,
                "A transmissão foi encerrada ou o convite expirou.",
            )
        })?;
    room.viewers
        .retain(|_, viewer| now.duration_since(viewer.seen) < LEASE);
    if action == "join" {
        if room.viewers.len() >= MAX_VIEWERS {
            return Err(failure(
                StatusCode::CONFLICT,
                "A sala já tem quatro espectadores.",
            ));
        }
        let generation = token()?;
        let key = token()?;
        room.viewers.insert(
            generation.clone(),
            Viewer {
                key: key.clone(),
                seen: now,
                to_host: vec![],
                to_viewer: vec![],
            },
        );
        return Ok(Json(
            json!({ "key": key, "generation": generation, "iceServers": app.ice_servers }),
        ));
    }

    let host = body.key == room.host;
    if host {
        room.seen = now;
    } else {
        let viewer = room
            .viewers
            .get_mut(&body.generation)
            .filter(|viewer| body.key == viewer.key)
            .ok_or_else(|| failure(StatusCode::NOT_FOUND, "Sua sessão foi encerrada."))?;
        viewer.seen = now;
    }
    match action.as_str() {
        "leave" => {
            if host {
                rooms.remove(&body.id);
            } else {
                room.viewers.remove(&body.generation);
            }
            Ok(Json(json!({})))
        }
        "state" => {
            let peers: Vec<_> = room
                .viewers
                .iter()
                .filter(|(generation, _)| host || **generation == body.generation)
                .map(|(generation, viewer)| {
                    let queue = if host {
                        &viewer.to_host
                    } else {
                        &viewer.to_viewer
                    };
                    let offset = body
                        .offsets
                        .get(generation)
                        .copied()
                        .unwrap_or_default()
                        .min(queue.len());
                    json!({ "generation": generation, "signals": &queue[offset..] })
                })
                .collect();
            Ok(Json(json!({ "peers": peers })))
        }
        "signal" => {
            let viewer = room
                .viewers
                .get_mut(&body.generation)
                .ok_or_else(|| failure(StatusCode::CONFLICT, "O espectador saiu da sala."))?;
            let kind = body.signal["type"].as_str().unwrap_or_default();
            let data = &body.signal["data"];
            let description_type = if host { "offer" } else { "answer" };
            let valid = if kind == "ice" {
                data["candidate"].as_str().is_some_and(|s| s.len() <= 2048)
            } else {
                kind == description_type
                    && data["type"] == kind
                    && data["sdp"].as_str().is_some_and(|s| s.len() <= 20_000)
            };
            if !valid {
                return Err(failure(StatusCode::BAD_REQUEST, "Sinal inválido."));
            }
            let queue = if host {
                &mut viewer.to_viewer
            } else {
                &mut viewer.to_host
            };
            if queue.len() >= MAX_SIGNALS {
                return Err(failure(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Limite de sinais atingido.",
                ));
            }
            queue.push(json!({ "type": kind, "data": data }));
            Ok(Json(json!({})))
        }
        _ => Err(failure(StatusCode::NOT_FOUND, "Operação inexistente.")),
    }
}

async fn headers(req: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        (
            "content-security-policy",
            "default-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        ),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let desktop =
        cfg!(windows) && env::var_os("PORT").is_none() && !env::args().any(|arg| arg == "--server");
    let bind = env::var("BIND").unwrap_or_else(|_| "127.0.0.1".into());
    let port = env::var("PORT")
        .unwrap_or_else(|_| "8787".into())
        .parse::<u16>()?;
    let ice_servers: Value = serde_json::from_str(
        &env::var("ICE_SERVERS")
            .unwrap_or_else(|_| r#"[{"urls":"stun:stun.l.google.com:19302"}]"#.into()),
    )?;
    if !ice_servers.is_array() {
        return Err("ICE_SERVERS deve ser uma lista JSON.".into());
    }
    let app = App {
        rooms: Arc::new(Mutex::new(HashMap::new())),
        ice_servers,
    };
    let rooms = app.rooms.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            let mut rooms = rooms.lock().expect("lock das salas");
            rooms.retain(|_, room| room.seen.elapsed() < LEASE);
            for room in rooms.values_mut() {
                room.viewers
                    .retain(|_, viewer| viewer.seen.elapsed() < LEASE);
            }
        }
    });
    let router = Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../web/index.html")) }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [("content-type", "text/javascript; charset=utf-8")],
                    include_str!("../web/app.js"),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async {
                (
                    [("content-type", "text/css; charset=utf-8")],
                    include_str!("../web/style.css"),
                )
            }),
        )
        .route("/api/{action}", post(api))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .layer(middleware::from_fn(headers))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(if desktop {
        ("127.0.0.1", 0)
    } else {
        (bind.as_str(), port)
    })
    .await?;
    println!(
        "TelaLink aberto em http://localhost:{}",
        listener.local_addr()?.port()
    );
    let router = if desktop {
        let key = token().map_err(|_| "Falha ao iniciar")?;
        desktop::launch(router, listener.local_addr()?.port(), key)?
    } else {
        router
    };
    axum::serve(listener, router).await?;
    Ok(())
}

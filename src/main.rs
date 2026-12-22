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
    desktop_key: Option<String>,
}

struct Room {
    changes: tokio::sync::watch::Sender<u64>,
    host: String,
    seen: Instant,
    viewers: HashMap<String, Viewer>,
}

struct Viewer {
    key: String,
    seen: Instant,
    to_host: Vec<Value>,
    to_viewer: Vec<Value>,
    // Offsets cumulativos já confirmados por cada leitor, usados para remover da fila
    // os sinais entregues e limitar apenas a fila pendente.
    host_read: usize,
    viewer_read: usize,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Message {
    id: String,
    key: String,
    generation: String,
    offsets: HashMap<String, usize>,
    signal: Value,
    revision: Option<u64>,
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
    if action == "state"
        && let Some(revision) = body.revision
    {
        // Subscribe under the same lock as mutations to avoid missing a join or an answer.
        let receiver = {
            let rooms = app.rooms.lock().expect("lock das salas");
            rooms.get(&body.id).and_then(|room| {
                let authorized = room.host == body.key
                    || room
                        .viewers
                        .get(&body.generation)
                        .is_some_and(|viewer| viewer.key == body.key);
                authorized.then(|| room.changes.subscribe())
            })
        };
        if let Some(mut receiver) = receiver {
            if *receiver.borrow_and_update() == revision {
                let _ = tokio::time::timeout(Duration::from_secs(5), receiver.changed()).await;
            }
        }
    }
    let mut rooms = app.rooms.lock().expect("lock das salas");
    let now = Instant::now();
    if action == "create" {
        if app.desktop_key.as_ref().is_some_and(|key| *key != body.key) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "Crie a sala no aplicativo Telinha.",
            ));
        }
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
                changes: tokio::sync::watch::channel(0).0,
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
        room.changes.send_modify(|revision| *revision += 1);
        let key = token()?;
        room.viewers.insert(
            generation.clone(),
            Viewer {
                key: key.clone(),
                seen: now,
                to_host: vec![],
                to_viewer: vec![],
                host_read: 0,
                viewer_read: 0,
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
                room.changes.send_modify(|revision| *revision += 1);
            }
            Ok(Json(json!({})))
        }
        "state" => {
            // Confirmação (ACK): o offset cumulativo informado pelo leitor remove da fila o
            // prefixo já entregue. Offsets são cumulativos, então a leitura acontece antes
            // da remoção e um offset antigo nunca reentrega sinais já confirmados.
            let peers: Vec<_> = room
                .viewers
                .iter_mut()
                .filter(|(generation, _)| host || **generation == body.generation)
                .map(|(generation, viewer)| {
                    let (queue, read) = if host {
                        (&mut viewer.to_host, &mut viewer.host_read)
                    } else {
                        (&mut viewer.to_viewer, &mut viewer.viewer_read)
                    };
                    let acked = body.offsets.get(generation).copied().unwrap_or_default();
                    let start = acked.saturating_sub(*read).min(queue.len());
                    let signals = queue[start..].to_vec();
                    let confirmed = acked.max(*read);
                    queue.drain(..(confirmed - *read).min(queue.len()));
                    *read = confirmed;
                    json!({ "generation": generation, "signals": signals })
                })
                .collect();
            Ok(Json(
                json!({ "peers": peers, "revision": *room.changes.borrow() }),
            ))
        }
        "signal" => {
            let viewer = room
                .viewers
                .get_mut(&body.generation)
                .ok_or_else(|| failure(StatusCode::CONFLICT, "O espectador saiu da sala."))?;
            let kind = body.signal["type"].as_str().unwrap_or_default();
            let data = &body.signal["data"];
            let description_type = if host { "offer" } else { "answer" };
            let valid = if !host && kind == "restart" {
                data == &json!({})
            } else if kind == "ice" {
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
            room.changes.send_modify(|revision| *revision += 1);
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
    let desktop = cfg!(windows) && !env::args().any(|arg| arg == "--server");
    let bind = env::var("BIND").unwrap_or_else(|_| "127.0.0.1".into());
    let port = if desktop {
        0
    } else {
        env::var("PORT")
            .unwrap_or_else(|_| "8787".into())
            .parse::<u16>()?
    };
    let ice_servers: Value = serde_json::from_str(
        &env::var("ICE_SERVERS")
            .unwrap_or_else(|_| r#"[{"urls":"stun:stun.l.google.com:19302"}]"#.into()),
    )?;
    if !ice_servers.is_array() {
        return Err("ICE_SERVERS deve ser uma lista JSON.".into());
    }
    let desktop_key = if desktop {
        Some(token().map_err(|_| "Falha ao iniciar")?)
    } else {
        None
    };
    let app = App {
        desktop_key: desktop_key.clone(),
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
        "Telinha aberto em http://localhost:{}",
        listener.local_addr()?.port()
    );
    let router = if let Some(key) = desktop_key {
        desktop::launch(router, listener.local_addr()?.port(), key)?
    } else {
        router
    };
    axum::serve(listener, router).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> App {
        App {
            rooms: Arc::new(Mutex::new(HashMap::new())),
            ice_servers: json!([]),
            desktop_key: Some("local".into()),
        }
    }

    async fn call(app: &App, action: &str, data: Value) -> ApiResult {
        api(
            State(app.clone()),
            Path(action.to_string()),
            Ok(Json(serde_json::from_value(data).unwrap())),
        )
        .await
    }

    #[tokio::test]
    async fn desktop_only_allows_local_room_creation() {
        let app = app();
        let error = call(&app, "create", json!({})).await.unwrap_err();
        assert_eq!(error.0, StatusCode::FORBIDDEN);
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        assert!(room["id"].is_string());
    }

    #[tokio::test]
    async fn waiting_host_sees_join_and_departure() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let mut query = json!({"id":room["id"], "key":room["key"], "revision":0});
        let watch = call(&app, "state", query.clone());
        let join = async {
            tokio::time::sleep(Duration::from_millis(15)).await;
            call(&app, "join", json!({"id":room["id"]}))
                .await
                .unwrap()
                .0
        };
        let (result, mut viewer) =
            tokio::join!(tokio::time::timeout(Duration::from_secs(1), watch), join);
        let state = result.unwrap().unwrap().0;
        assert_eq!(state["peers"][0]["generation"], viewer["generation"]);
        query["revision"] = state["revision"].clone();
        viewer["id"] = room["id"].clone();
        let _ = call(&app, "leave", viewer).await.unwrap();
        let next = tokio::time::timeout(Duration::from_secs(1), call(&app, "state", query))
            .await
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(next["peers"], json!([]));
    }

    async fn send_answer(app: &App, room: &Value, generation: &str, key: &Value) -> ApiResult {
        call(
            app,
            "signal",
            json!({
                "id": room["id"],
                "key": key,
                "generation": generation,
                "signal": {"type": "answer", "data": {"type": "answer", "sdp": "v1"}}
            }),
        )
        .await
    }

    fn offsets(generation: &str, value: usize) -> Value {
        let mut map = serde_json::Map::new();
        map.insert(generation.to_string(), json!(value));
        Value::Object(map)
    }

    #[tokio::test]
    async fn acknowledged_signals_are_compacted_without_re_delivery() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let viewer = call(&app, "join", json!({"id":room["id"]}))
            .await
            .unwrap()
            .0;
        let generation = viewer["generation"].as_str().unwrap();
        for _ in 0..2 {
            send_answer(&app, &room, generation, &viewer["key"])
                .await
                .unwrap()
                .unwrap();
        }
        let mut query = json!({"id":room["id"], "key":room["key"]});
        query["offsets"] = offsets(generation, 1);
        let state = call(&app, "state", query.clone()).await.unwrap().unwrap().0;
        let signals = state["peers"][0]["signals"].as_array().unwrap();
        assert_eq!(signals.len(), 1, "entrega apenas o sinal não confirmado");
        // O prefixo confirmado foi removido: um offset regredido não reentrega o primeiro sinal.
        query["offsets"] = offsets(generation, 0);
        let again = call(&app, "state", query).await.unwrap().unwrap().0;
        let signals = again["peers"][0]["signals"].as_array().unwrap();
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0]["data"]["sdp"], "v1");
    }

    #[tokio::test]
    async fn signal_limit_covers_only_the_pending_queue() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let viewer = call(&app, "join", json!({"id":room["id"]}))
            .await
            .unwrap()
            .0;
        let generation = viewer["generation"].as_str().unwrap().to_string();
        for _ in 0..96 {
            send_answer(&app, &room, &generation, &viewer["key"])
                .await
                .unwrap()
                .unwrap();
        }
        let full = send_answer(&app, &room, &generation, &viewer["key"])
            .await
            .unwrap_err();
        assert_eq!(full.0, StatusCode::TOO_MANY_REQUESTS);
        // O anfitrião confirma tudo; a fila pendente esvazia e o envio volta a funcionar.
        let ack = json!({"id":room["id"], "key":room["key"], "offsets": offsets(&generation, 96)});
        call(&app, "state", ack).await.unwrap().unwrap();
        send_answer(&app, &room, &generation, &viewer["key"])
            .await
            .unwrap()
            .unwrap();
    }
}

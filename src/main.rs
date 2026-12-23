#![cfg_attr(windows, windows_subsystem = "windows")]
// O subsystem "windows" não abre console; no modo --server alocamos um para que
// a URL e os avisos apareçam ao rodar `cargo run -- --server`.
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn AllocConsole() -> i32;
}
mod desktop;
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode},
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
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const LEASE: Duration = Duration::from_secs(45);
const MAX_VIEWERS: usize = 4;
const MAX_ROOMS: usize = 64;
const MAX_SIGNALS: usize = 96;
// Limites por IP (janela móvel) para que um único cliente não encha o servidor.
const CREATE_LIMIT: usize = 10;
const JOIN_LIMIT: usize = 30;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const MAX_TRACKED_IPS: usize = 4096;

#[derive(Clone)]
struct App {
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    ice_servers: Value,
    desktop_key: Option<String>,
    limits: Arc<Limiter>,
}

/// Janela móvel por ação: instantes dos pedidos recentes de um mesmo IP.
type Window = (Vec<Instant>, Vec<Instant>);

/// Limita pedidos por IP com uma janela móvel, sem dependências externas.
#[derive(Default)]
struct Limiter {
    // Por IP: (criações, entradas) feitas dentro da janela atual.
    hits: Mutex<HashMap<IpAddr, Window>>,
}

// O cabeçalho só é confiável quando a origem é o servidor local do modo desktop,
// alcançável externamente apenas pelo Cloudflare Tunnel iniciado pelo próprio app.
fn client_ip(peer: SocketAddr, headers: &HeaderMap, trust_cloudflare: bool) -> IpAddr {
    if trust_cloudflare
        && let Some(ip) = headers
            .get("cf-connecting-ip")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<IpAddr>().ok())
    {
        return ip;
    }
    peer.ip()
}

impl Limiter {
    /// Registra o pedido e informa se o IP ainda tem cota no minuto corrente.
    fn allow(&self, ip: IpAddr, create: bool) -> bool {
        let mut hits = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        // Poda preguiçosa: com o mapa grande, descarta IPs sem pedidos recentes.
        if !hits.contains_key(&ip) && hits.len() >= MAX_TRACKED_IPS {
            hits.retain(|_, (creates, joins)| {
                creates
                    .iter()
                    .chain(joins.iter())
                    .any(|seen| now.duration_since(*seen) < RATE_WINDOW)
            });
            // Sem espaço depois da poda, não adiciona outro IP: evita crescimento
            // ilimitado do mapa quando muitos endereços diferentes chegam ativos.
            if hits.len() >= MAX_TRACKED_IPS {
                return false;
            }
        }
        let entry = hits.entry(ip).or_default();
        let (bucket, limit) = if create {
            entry
                .0
                .retain(|seen| now.duration_since(*seen) < RATE_WINDOW);
            (&mut entry.0, CREATE_LIMIT)
        } else {
            entry
                .1
                .retain(|seen| now.duration_since(*seen) < RATE_WINDOW);
            (&mut entry.1, JOIN_LIMIT)
        };
        if bucket.len() >= limit {
            return false;
        }
        bucket.push(now);
        true
    }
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
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(action): Path<String>,
    body: Result<Json<Message>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let Json(body) =
        body.map_err(|e| failure(e.status(), "Mensagem inválida ou grande demais."))?;
    // No modo desktop, o origin fica preso a 127.0.0.1 e recebe tráfego via Cloudflare
    // Tunnel. Nesse caso, CF-Connecting-IP identifica o visitante real. Nos demais
    // modos, nunca confiamos em cabeçalhos encaminhados fornecidos pelo cliente.
    let ip = client_ip(peer, &headers, app.desktop_key.is_some());
    if (action == "create" || action == "join") && !app.limits.allow(ip, action == "create") {
        return Err(failure(
            StatusCode::TOO_MANY_REQUESTS,
            if action == "create" {
                "Muitas salas criadas deste endereço. Aguarde um minuto."
            } else {
                "Muitas entradas deste endereço. Aguarde um minuto."
            },
        ));
    }
    if action == "state"
        && let Some(revision) = body.revision
    {
        // Subscribe under the same lock as mutations to avoid missing a join or an answer.
        let receiver = {
            let rooms = app.rooms.lock().unwrap_or_else(|e| e.into_inner());
            rooms.get(&body.id).and_then(|room| {
                let authorized = room.host == body.key
                    || room
                        .viewers
                        .get(&body.generation)
                        .is_some_and(|viewer| viewer.key == body.key);
                authorized.then(|| room.changes.subscribe())
            })
        };
        if let Some(mut receiver) = receiver
            && *receiver.borrow_and_update() == revision
        {
            let _ = tokio::time::timeout(Duration::from_secs(5), receiver.changed()).await;
        }
    }
    let mut rooms = app.rooms.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    if action == "create" && app.desktop_key.as_ref().is_some_and(|key| *key != body.key) {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "Crie a sala no aplicativo Telinha.",
        ));
    }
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
    if action == "join" && room.viewers.len() >= MAX_VIEWERS {
        return Err(failure(
            StatusCode::CONFLICT,
            "A sala já tem quatro espectadores.",
        ));
    }
    if action == "join" {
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
    #[cfg(windows)]
    if !desktop {
        // windows_subsystem = "windows" não traz console: aloque um para que
        // a URL do servidor apareça ao rodar `cargo run -- --server`.
        unsafe {
            AllocConsole();
        }
    }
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
        limits: Arc::new(Limiter::default()),
    };
    let rooms = app.rooms.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            let mut rooms = rooms.lock().unwrap_or_else(|e| e.into_inner());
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
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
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
            limits: Arc::default(),
        }
    }

    async fn call_from(ip: SocketAddr, app: &App, action: &str, data: Value) -> ApiResult {
        api(
            State(app.clone()),
            ConnectInfo(ip),
            HeaderMap::new(),
            Path(action.to_string()),
            Ok(Json(serde_json::from_value(data).unwrap())),
        )
        .await
    }

    async fn call(app: &App, action: &str, data: Value) -> ApiResult {
        call_from("127.0.0.1:40000".parse().unwrap(), app, action, data).await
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

    async fn send_answer(app: &App, room: &Value, generation: &str, key: &Value) {
        let _ = call(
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
        .unwrap();
    }

    async fn send_answer_result(
        app: &App,
        room: &Value,
        generation: &str,
        key: &Value,
    ) -> ApiResult {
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
            send_answer(&app, &room, generation, &viewer["key"]).await;
        }
        let mut query = json!({"id":room["id"], "key":room["key"]});
        query["offsets"] = offsets(generation, 1);
        let state = call(&app, "state", query.clone()).await.unwrap().0;
        let signals = state["peers"][0]["signals"].as_array().unwrap();
        assert_eq!(signals.len(), 1, "entrega apenas o sinal não confirmado");
        // O prefixo confirmado foi removido: um offset regredido não reentrega o primeiro sinal.
        query["offsets"] = offsets(generation, 0);
        let again = call(&app, "state", query).await.unwrap().0;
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
            send_answer(&app, &room, &generation, &viewer["key"]).await;
        }
        let full = send_answer_result(&app, &room, &generation, &viewer["key"])
            .await
            .unwrap_err();
        assert_eq!(full.0, StatusCode::TOO_MANY_REQUESTS);
        // O anfitrião confirma tudo; a fila pendente esvazia e o envio volta a funcionar.
        let ack = json!({"id":room["id"], "key":room["key"], "offsets": offsets(&generation, 96)});
        let _ = call(&app, "state", ack).await.unwrap();
        send_answer(&app, &room, &generation, &viewer["key"]).await;
    }

    #[test]
    fn cloudflare_client_ip_is_used_only_for_the_local_tunnel_mode() {
        let peer: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "203.0.113.9".parse().unwrap());

        let trusted = client_ip(peer, &headers, true);
        assert_eq!(trusted, "203.0.113.9".parse::<IpAddr>().unwrap());

        let untrusted = client_ip(peer, &headers, false);
        assert_eq!(untrusted, peer.ip());
    }

    #[test]
    fn invalid_cloudflare_client_ip_falls_back_to_peer_ip() {
        let peer: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "not-an-ip".parse().unwrap());
        assert_eq!(client_ip(peer, &headers, true), peer.ip());
    }

    #[tokio::test]
    async fn creations_are_rate_limited_per_ip() {
        let app = app();
        for _ in 0..CREATE_LIMIT {
            assert!(call(&app, "create", json!({"key":"local"})).await.is_ok());
        }
        let error = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap_err();
        assert_eq!(error.0, StatusCode::TOO_MANY_REQUESTS);
        // Um IP diferente tem cota própria e continua criando salas.
        // Outra porta do mesmo IP NÃO cria uma cota nova.
        let same_ip_new_port = "127.0.0.1:40001".parse().unwrap();
        let same_ip = call_from(same_ip_new_port, &app, "create", json!({"key":"local"}))
            .await
            .unwrap_err();
        assert_eq!(same_ip.0, StatusCode::TOO_MANY_REQUESTS);

        // Um IP realmente diferente mantém sua própria cota.
        let other_ip = "127.0.0.2:40000".parse().unwrap();
        assert!(
            call_from(other_ip, &app, "create", json!({"key":"local"}))
                .await
                .is_ok()
        );
    }


    #[test]
    fn limiter_never_exceeds_the_tracked_ip_cap() {
        let limiter = Limiter::default();
        for raw in 0..MAX_TRACKED_IPS as u32 {
            let ip = IpAddr::V4(std::net::Ipv4Addr::from(raw));
            assert!(limiter.allow(ip, true));
        }
        assert_eq!(limiter.hits.lock().unwrap().len(), MAX_TRACKED_IPS);
        let overflow: IpAddr = "203.0.113.10".parse().unwrap();
        assert!(!limiter.allow(overflow, true));
        assert_eq!(limiter.hits.lock().unwrap().len(), MAX_TRACKED_IPS);
        // IPs já conhecidos continuam a poder usar a sua quota normal.
        assert!(limiter.allow(IpAddr::V4(std::net::Ipv4Addr::from(1)), true));
    }

    #[test]
    fn limiter_reclaims_expired_ips_before_admitting_new_ones() {
        let limiter = Limiter::default();
        let stale = Instant::now() - RATE_WINDOW - Duration::from_secs(1);
        {
            let mut hits = limiter.hits.lock().unwrap();
            for raw in 0..MAX_TRACKED_IPS as u32 {
                hits.insert(
                    IpAddr::V4(std::net::Ipv4Addr::from(raw)),
                    (vec![stale], vec![]),
                );
            }
        }
        let next: IpAddr = "203.0.113.11".parse().unwrap();
        assert!(limiter.allow(next, true));
        let hits = limiter.hits.lock().unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits.contains_key(&next));
    }

    #[tokio::test]
    async fn room_rejects_a_fifth_viewer() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        for index in 1..=MAX_VIEWERS {
            let ip: SocketAddr = format!("10.0.0.{}:40000", index).parse().unwrap();
            assert!(
                call_from(ip, &app, "join", json!({"id":room["id"]}))
                    .await
                    .is_ok()
            );
        }
        let error = call_from(
            "10.0.1.1:40000".parse().unwrap(),
            &app,
            "join",
            json!({"id":room["id"]}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::CONFLICT);
        let state = call(&app, "state", json!({"id":room["id"],"key":room["key"]}))
            .await
            .unwrap()
            .0;
        assert_eq!(state["peers"].as_array().unwrap().len(), MAX_VIEWERS);
    }

    #[tokio::test]
    async fn room_rejects_creation_after_the_global_room_cap() {
        let app = app();
        for index in 1..=MAX_ROOMS {
            let ip: SocketAddr = format!("10.1.0.{}:40000", index).parse().unwrap();
            assert!(
                call_from(ip, &app, "create", json!({"key":"local"}))
                    .await
                    .is_ok()
            );
        }
        let error = call_from(
            "10.1.1.1:40000".parse().unwrap(),
            &app,
            "create",
            json!({"key":"local"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn expired_rooms_and_viewer_leases_are_rejected() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        {
            let mut rooms = app.rooms.lock().unwrap();
            rooms.get_mut(room["id"].as_str().unwrap()).unwrap().seen =
                Instant::now() - LEASE - Duration::from_secs(1);
        }
        let expired = call(
            &app,
            "state",
            json!({"id":room["id"],"key":room["key"]}),
        )
        .await
        .unwrap_err();
        assert_eq!(expired.0, StatusCode::NOT_FOUND);

        let second = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let viewer = call(&app, "join", json!({"id":second["id"]}))
            .await
            .unwrap()
            .0;
        {
            let mut rooms = app.rooms.lock().unwrap();
            let room = rooms.get_mut(second["id"].as_str().unwrap()).unwrap();
            room.viewers.get_mut(viewer["generation"].as_str().unwrap()).unwrap().seen =
                Instant::now() - LEASE - Duration::from_secs(1);
        }
        let expired_viewer = call(
            &app,
            "state",
            json!({"id":second["id"],"generation":viewer["generation"],"key":viewer["key"]}),
        )
        .await
        .unwrap_err();
        assert_eq!(expired_viewer.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn host_and_viewer_keys_cannot_be_forged() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let viewer = call(&app, "join", json!({"id":room["id"]}))
            .await
            .unwrap()
            .0;
        let bad_host = call(
            &app,
            "state",
            json!({"id":room["id"],"key":"wrong-host-key"}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_host.0, StatusCode::NOT_FOUND);
        let bad_viewer = call(
            &app,
            "state",
            json!({"id":room["id"],"generation":viewer["generation"],"key":"wrong-viewer-key"}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_viewer.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn joins_are_rate_limited_per_ip() {
        let app = app();
        let room = call(&app, "create", json!({"key":"local"}))
            .await
            .unwrap()
            .0;
        let join = json!({"id":room["id"]});
        // Tentativas contam para a cota mesmo quando a sala responde conflito.
        for _ in 0..JOIN_LIMIT {
            let _ = call(&app, "join", join.clone()).await;
        }
        let error = call(&app, "join", join).await.unwrap_err();
        assert_eq!(error.0, StatusCode::TOO_MANY_REQUESTS);
    }
}

use axum::{Json, Router, http::StatusCode, routing::post};
use serde_json::{Value, json};
use std::{
    env,
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x08000000);
}

#[derive(Default)]
struct Tunnel {
    child: Option<Child>,
    address: Option<String>,
    error: Option<String>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn start_tunnel(state: &Arc<Mutex<Tunnel>>, port: u16) -> std::io::Result<()> {
    // Exige a cópia ao lado do executável do Telinha: nunca resolve pelo PATH,
    // que permitiria um cloudflared substituído por outro programa (hijack).
    let executable = env::current_exe()?.with_file_name("cloudflared.exe");
    if !executable.exists() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "cloudflared.exe não está na mesma pasta do executável do Telinha.",
        ));
    }
    spawn_connector(state, port, executable)
}

/// Igualdade em tempo constante para comparar a chave sem expor o conteúdo
/// pelo tempo de resposta (sem dependências externas).
fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for (x, y) in a.iter().zip(b) {
        diff |= (x ^ y) as usize;
    }
    diff == 0
}

fn spawn_connector(
    state: &Arc<Mutex<Tunnel>>,
    port: u16,
    executable: PathBuf,
) -> std::io::Result<()> {
    let mut tunnel = state.lock().unwrap();
    if tunnel.child.is_some() {
        return Ok(());
    }
    let mut command = Command::new(executable);
    #[cfg(windows)]
    hide_console(&mut command);
    let mut child = command
        .args([
            "tunnel",
            "--no-autoupdate",
            "--url",
            &format!("http://127.0.0.1:{port}"),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let logs = child.stderr.take().unwrap();
    let pid = child.id();
    tunnel.child = Some(child);
    tunnel.error = None;
    let deadline = Arc::downgrade(state);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(45));
        if let Some(shared) = deadline.upgrade() {
            let mut tunnel = shared.lock().unwrap();
            if tunnel.child.as_ref().map(Child::id) == Some(pid) && tunnel.address.is_none() {
                *tunnel = Tunnel::default();
                tunnel.error =
                    Some("O link demorou demais. Verifique a rede e tente de novo.".into());
            }
        }
    });
    let shared = state.clone();
    std::thread::spawn(move || {
        let mut address = None;
        let mut registered = false;
        for line in BufReader::new(logs).lines().map_while(Result::ok) {
            if line.contains("Registered tunnel connection") {
                registered = true;
            }
            for word in line.split_whitespace() {
                if let Some(name) = word
                    .strip_prefix("https://")
                    .and_then(|s| s.strip_suffix(".trycloudflare.com"))
                {
                    if !name.is_empty()
                        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                    {
                        address = Some(word.to_owned());
                    }
                }
            }
            if registered && address.is_some() {
                let mut tunnel = shared.lock().unwrap();
                if tunnel.child.as_ref().map(Child::id) == Some(pid) {
                    tunnel.address = address.take();
                }
            }
        }
        let mut tunnel = shared.lock().unwrap();
        if tunnel.child.as_ref().map(Child::id) == Some(pid) {
            *tunnel = Tunnel::default();
            tunnel.error = Some("O túnel fechou. Confira sua conexão e tente de novo.".into());
        }
    });
    Ok(())
}

pub fn launch(router: Router, port: u16, key: String) -> std::io::Result<Router> {
    let url = format!("http://127.0.0.1:{port}/#app={key}");
    let state = Arc::new(Mutex::new(Tunnel::default()));
    let last_seen = Arc::new(Mutex::new(Instant::now()));
    let heartbeat = last_seen.clone();
    let tunnel = state.clone();
    let router = router.route("/desktop", post(move |Json(body): Json<Value>| async move {
        if !constant_time_eq(body["key"].as_str().unwrap_or_default(), &key) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error":"Acesso negado."})),
            );
        }
        *heartbeat.lock().unwrap() = Instant::now();
        match body["action"].as_str() {
            Some("open") => {
                if let Err(error) = start_tunnel(&tunnel, port) {
                    let message = if error.kind() == std::io::ErrorKind::NotFound {
                        "Coloque o cloudflared.exe na mesma pasta do executável do Telinha."
                    } else {
                        "Abra o Telinha pelo pacote completo ou instale o cloudflared."
                    };
                    return (StatusCode::OK, Json(json!({"error": message})));
                }
            }
            Some("close") => *tunnel.lock().unwrap() = Tunnel::default(),
            _ => {}
        }
        let info = tunnel.lock().unwrap();
        (
            StatusCode::OK,
            Json(json!({"url": info.address, "error": info.error, "running": info.child.is_some()})),
        )
    }));
    let browser = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .iter()
        .filter_map(env::var_os)
        .flat_map(|root| {
            [
                "Microsoft/Edge/Application/msedge.exe",
                "Google/Chrome/Application/chrome.exe",
            ]
            .map(|path| PathBuf::from(&root).join(path))
        })
        .find(|path| path.exists());
    if let Some(browser) = browser {
        let profile =
            PathBuf::from(env::var_os("LOCALAPPDATA").unwrap_or_default()).join("Telinha/Perfil");
        Command::new(browser)
            .arg(format!("--app={url}"))
            .arg(format!("--user-data-dir={}", profile.display()))
            .args([
                "--no-first-run",
                "--no-default-browser-check",
                "--window-size=1240,820",
            ])
            .spawn()?;
    } else {
        Command::new("explorer.exe").arg(url).spawn()?;
    }
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(5));
            if last_seen.lock().unwrap().elapsed() > Duration::from_secs(150) {
                *state.lock().unwrap() = Tunnel::default();
                std::process::exit(0);
            }
        }
    });
    Ok(router)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_failure_clears_the_invite() {
        let shared = Arc::new(Mutex::new(Tunnel::default()));
        let missing = PathBuf::from("missing-telinha-test-connector.exe");
        assert!(spawn_connector(&shared, 0, missing).is_err());
        let info = shared.lock().unwrap();
        assert!(info.address.is_none());
        assert!(info.child.is_none());
    }

    #[test]
    fn constant_time_eq_compares_content_only() {
        assert!(constant_time_eq("", ""));
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
        assert!(!constant_time_eq("", "a"));
    }
}

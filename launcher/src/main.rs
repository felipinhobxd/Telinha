#![windows_subsystem = "windows"]
use std::{env, path::PathBuf, process::Command};

#[cfg(windows)]
fn show_error(message: &str) {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, title: *const u16, style: u32) -> i32;
    }
    let title: Vec<_> = "Telinha".encode_utf16().chain([0]).collect();
    let text: Vec<_> = message.encode_utf16().chain([0]).collect();
    // Both null-terminated strings live for the duration of this synchronous call.
    unsafe {
        MessageBoxW(0, text.as_ptr(), title.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn show_error(message: &str) {
    eprintln!("{message}");
}

fn main() {
    let url = option_env!("TELINHA_SITE").unwrap_or("");
    let domain = url
        .strip_prefix("https://")
        .unwrap_or("")
        .trim_end_matches('/');
    if !domain.contains('.')
        || !domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        show_error(
            "O site do Telinha não foi configurado nesta versão. Baixe a versão publicada no GitHub.",
        );
        return;
    }
    for dir in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .iter()
        .filter_map(env::var_os)
    {
        for path in [
            "Microsoft/Edge/Application/msedge.exe",
            "Google/Chrome/Application/chrome.exe",
        ] {
            let exe = PathBuf::from(&dir).join(path);
            if exe.is_file()
                && Command::new(exe)
                    .arg(format!("--app={url}"))
                    .arg("--window-size=1240,820")
                    .spawn()
                    .is_ok()
            {
                return;
            }
        }
    }
    show_error(&format!(
        "Não consegui abrir Edge ou Chrome. Abra {url} no navegador."
    ));
}

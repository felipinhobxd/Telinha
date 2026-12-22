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

/// Escolha documentada: instância dupla mostra caixa de mensagem e sai.
/// O mutex existe enquanto o processo que o criou estiver vivo; ao encerrar,
/// o Windows o descarta sozinho (o handle vazado é liberado no exit), então
/// não há vazamento nem travamento em execução seguinte. O Launcher sai
/// logo após abrir o navegador, então o mutex cobre a corrida de duplo
/// clique/relançamento imediato, não a vida inteira da janela.
#[cfg(windows)]
fn already_running() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateMutexW(
            attributes: *const core::ffi::c_void,
            initial_owner: i32,
            name: *const u16,
        ) -> isize;
    }
    const ERROR_ALREADY_EXISTS: i32 = 183;
    let name: Vec<_> = "Local\\TelinhaInstanciaUnica"
        .encode_utf16()
        .chain([0])
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle == 0 {
        return false; // sem mutex disponível, não bloqueamos a abertura
    }
    std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ALREADY_EXISTS)
}

#[cfg(not(windows))]
fn already_running() -> bool {
    false
}

/// Perfil dedicado para o navegador não misturar com o perfil pessoal do
/// usuário: %LOCALAPPDATA%\Telinha\Profile (fallback: pasta do executável).
fn profile_dir() -> Option<PathBuf> {
    if let Some(data) = env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(data).join("Telinha").join("Profile"));
    }
    let exe = env::current_exe().ok()?;
    exe.parent().map(|dir| dir.join("Profile"))
}

fn main() {
    if already_running() {
        show_error("Telinha já está aberto.\n\nConfira a janela na barra de tarefas.");
        return;
    }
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
            "O site do Telinha não foi configurado nesta versão do aplicativo. Baixe a versão oficial publicada no GitHub (github.com/felipinhobxd/Telinha).",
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
            if exe.is_file() {
                let mut command = Command::new(exe);
                command.arg(format!("--app={url}"));
                command.arg("--window-size=1240,820");
                if let Some(profile) = profile_dir() {
                    command.arg(format!("--user-data-dir={}", profile.display()));
                }
                command.arg("--no-first-run");
                command.arg("--no-default-browser-check");
                if command.spawn().is_ok() {
                    return;
                }
            }
        }
    }
    show_error(&format!(
        "Não consegui abrir Edge ou Chrome. Abra {url} no navegador."
    ));
}

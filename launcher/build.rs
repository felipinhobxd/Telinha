fn main() {
    println!("cargo:rerun-if-env-changed=TELINHA_SITE");
    println!("cargo:rerun-if-changed=../dist/telinha.ico");
    println!("cargo:rerun-if-changed=app.rc");
    if std::env::var("TELINHA_SITE").is_err() {
        println!(
            "cargo:warning=TELINHA_SITE nao definido: o launcher compilado avisara que o site nao foi configurado (ex.: TELINHA_SITE=https://felipinhobxd.github.io/Telinha/)"
        );
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("app.rc", embed_resource::NONE).manifest_required().unwrap_or_else(|erro| {
            panic!(
                "Nao foi possivel compilar app.rc (icone do launcher): {erro}.\n\
                 Rode 'node icons.mjs' na raiz (gera ../dist/telinha.ico) e use o toolchain\n\
                 msvc (Build Tools com Windows SDK, que fornecem rc.exe) ou instale o\n\
                 windres do MinGW para o toolchain gnu. No GitHub Actions o ambiente\n\
                 windows-latest ja inclui tudo isso."
            )
        });
    }
}

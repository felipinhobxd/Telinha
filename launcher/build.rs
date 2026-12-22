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
        embed_resource::compile("app.rc", embed_resource::NONE)
            .manifest_required()
            .expect("Execute 'node icons.mjs' na raiz do projeto antes de compilar o launcher (gera ../dist/telinha.ico)");
    }
}

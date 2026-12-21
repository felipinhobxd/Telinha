fn main() {
    println!("cargo:rerun-if-env-changed=TELINHA_SITE");
    println!("cargo:rerun-if-changed=../dist/telinha.ico");
    println!("cargo:rerun-if-changed=app.rc");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("app.rc", embed_resource::NONE)
            .manifest_required()
            .expect("Execute node icons.mjs antes de compilar");
    }
}

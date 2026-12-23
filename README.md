# Telinha

Compartilhamento de tela para até quatro amigos, com WebRTC, áudio opcional e identidade visual escura com detalhes roxos e pixel art.

**Este repositório é o fork `felipinhobxd/Telinha`, em desenvolvimento ativo.**
O projeto original é [`nathanlr1212/Telinha`](https://github.com/nathanlr1212/Telinha) — não confunda os dois: issues, releases e hospedagem deste fork são independentes.

| Versão | Estado | Onde roda |
|---|---|---|
| **Hospedada (principal)** | GitHub Pages (100% grátis) | Site estático (GitHub Pages; alternativas: Netlify, Cloudflare Pages, Vercel) + Supabase + TURN (Metered/coturn/Cloudflare) |
| **Portátil Windows (launcher)** | 2.0 — abre o site hospedado em janela própria | Executável `Telinha.exe` |
| **Servidor local (legado)** | Mantido durante a transição; salas em memória | `cargo run -- --server` (Axum + Cloudflare Quick Tunnel) |

A versão legada continua funcionando e é útil para testes sem Supabase, mas **perfis, amizades e moderação só existem na edição hospedada**.

## Como funciona a edição hospedada

1. Perfil sem senha: nome, foto opcional e um código pessoal. A sessão anônima fica vinculada ao navegador e ao domínio.
2. Amizades por código: quem tem sua sala ativa aparece na lista dos amigos, que podem pedir entrada.
3. O anfitrião aprova ou recusa cada espectador, e pode expulsar. **Recusar** permite nova tentativa; **expulsar** bloqueia aquela identidade na sala enquanto ela existir.
4. Até quatro espectadores simultâneos, com estatísticas de resolução, FPS, Mbps e qualidade de conexão.
5. Qualidade **automática** (padrão): o anfitrião monitora perda de pacotes, RTT e relatórios de cada espectador pelo canal de controle, e ajusta bitrate/escala/FPS **por conexão**, sem renegociar nem afetar os outros. Ou escolha um perfil fixo (1080p/720p, 60/30 FPS).
6. Recuperação: ICE restart, reconstrução da conexão pelo anfitrião, re-tentativa de sinais com deduplicação e ACK — quedas curtas de rede ou da API não encerram a transmissão.
7. Exclusão de conta: **Perfil e amigos → Apagar meu perfil e dados** remove perfil, amizades, salas e assentos no ato. A identidade anônima em `auth.users` só é apagada por purge administrativo (sem nenhum dado pessoal restante).

## Rodar localmente

Requisitos: Node.js 22+, Rust 1.88+ (só para legado/launcher) e Edge ou Chrome (testes de navegador).

```powershell
npm ci
# Build hospedado exige as variáveis públicas do Supabase:
$env:SUPABASE_URL = 'https://SEU-PROJETO.supabase.co'
$env:SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_...'
npm run build   # gera dist/
```

`dist/` é estático: sirva com qualquer servidor de arquivos. Para o **legado**, `cargo run --locked -- --server` abre http://localhost:8787 (a URL `/` serve a interface; salas ficam em memória e expiram em 45 s sem atividade).

## Testes

```powershell
npm run test:db        # autorização, ACK, moderação e quotas (PGlite)
npm run test:concurrency # concorrência de espectadores e quota de códigos inválidos em PostgreSQL real (requer DATABASE_URL e psql)
npm run test:browser   # E2E: 4 vídeos, quedas, sinalização, recarga e expulsão (Playwright/Edge)
npm run test:pwa       # Navegador real: instalação, offline, atualização incompleta e rollback do Service Worker
npm run test:sw        # Service Worker: instalação, assets essenciais, cache parcial e rollback
npm run test:workflows # actions imutáveis, permissões mínimas e atualização de dependências
npm test               # todas as verificações acima
cargo test --locked    # servidor legado (compactação por ACK, limites, túnel)
cargo clippy --all-targets --all-features -- -D warnings
cargo fmt --check
```

Depois do deploy no GitHub Pages, o workflow `Pages` também executa um smoke test HTTP dos recursos publicados (HTML, CSP, JavaScript, CSS, manifesto, Service Worker e ícones). As auditorias de segurança rodam automaticamente toda segunda-feira, além de PRs e pushes.

O que cada camada cobre de verdade:

- **`test:db`**: executa as migrations em PGlite e valida RLS/RPC — isolamento entre usuários, limite sequencial de espectadores, expulsão vs. recusa, ACK/remoção de sinais confirmados, fila pendente de 128, expiração de salas, exclusão de conta e rate limit de tentativas de códigos inválidos. PGlite é single-connection; por isso não é usado para alegar concorrência real.
- **`test:concurrency`**: aplica as migrations em PostgreSQL real; disputa cinco aprovações em conexões independentes (quatro passam) e confirma que dez códigos inválidos consomem a quota e a 11ª tentativa é bloqueada.
- **`test:browser`**: navegador real (Playwright) conversando pela API simulada — 4 vídeos simultâneos, 5º espectador recusado, 48 s sem sinalização com vídeo vivo, retomada após queda breve, recarga com confirmação, expulsão. TURN é **simulado** (veja limitações abaixo).
- **`test:sw`**: executa o Service Worker em um harness de teste e verifica que HTML/JS/CSS são obrigatórios, que ícones ausentes não bloqueiam a instalação e que uma instalação incompleta preserva o cache anterior.
- **`test:workflows`**: verifica SHAs imutáveis em todos os workflows, permissões mínimas, checks de segurança, CodeQL e auditoria de dependências e configuração do Dependabot.
- **`cargo test`**: compactação por ACK do servidor legado, limites por IP, ciclo completo sala → entrada → saída.

## Configuração externa (exige o dono da infraestrutura)

Nada disto pode ser validado só com os testes locais — o passo a passo completo está em [`docs/OPERACOES.md`](docs/OPERACOES.md) e [`DEPLOY-GRATIS.md`](DEPLOY-GRATIS.md):

1. **Supabase**: projeto de teste, login anônimo, `supabase db push` das **cinco** migrations, Realtime privado, cron ativo.
2. **Hospedagem**: GitHub Pages (Settings → Pages → Source: "GitHub Actions") com `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY` — valores públicos, somente isso no frontend. Alternativas: Netlify, Cloudflare Pages, Vercel (ver [`DEPLOY-GRATIS.md`](DEPLOY-GRATIS.md)).
3. **TURN**: uma das opções — coturn (secrets `COTURN_SECRET` + `COTURN_HOST`, ver [`deploy/coturn/LEIA-ME.md`](deploy/coturn/LEIA-ME.md)), Metered Open Relay (secret `METERED_TURN_API`, ver seção 4A de [`DEPLOY-GRATIS.md`](DEPLOY-GRATIS.md)), ou Cloudflare (secrets `TURN_KEY_ID`, `TURN_API_TOKEN`), além de `SITE_ORIGIN` na Edge Function `turn`.

**Validação que exige infraestrutura real** (não coberta por mocks): conexão via relay TURN de verdade, ICE restart trocando de rede (Wi‑Fi ↔ cabo), áudio estéreo em duas redes diferentes e iOS Safari (tela cheia, instalação PWA). Registre os resultados em `edge://webrtc-internals`.

## Compilar o launcher Windows

```powershell
node icons.mjs                     # gera dist/telinha.ico
$env:TELINHA_SITE = 'https://felipinhobxd.github.io/Telinha/'   # HTTPS exato; com ou sem subcaminho
cargo build --release --locked --manifest-path launcher/Cargo.toml
# launcher/target/release/telinha.exe
```

Precisa de `rc.exe` (Windows SDK / toolchain MSVC) ou `windres` (MinGW). O GitHub Actions (`windows-latest`) já inclui tudo; sem `TELINHA_SITE` o launcher compila e avisa que o site não foi configurado.

## CI

`.github/workflows/build.yml` roda em PRs e pushes: `rust`, `web`, `edge`, `concurrency` e `windows`; `release` só roda em tags `v*`. `.github/workflows/security.yml` adiciona `workflow-security` (zizmor), `gitleaks`, `dependency-audit`, `codeql-js` e `codeql-rust`. `.github/workflows/pages.yml` publica o site no GitHub Pages a cada push em `main`. Para exigir PR e os dez checks antes de integrar, siga [.github/BRANCH_PROTECTION.md](.github/BRANCH_PROTECTION.md). A regra de proteção precisa ser habilitada nas configurações do GitHub.

## Mapa do repositório

```
web/            # interface (app.js, cloud.js, style.css, sw.js, manifest)
supabase/
  migrations/   # 5 migrations: núcleo, amizades, ACK de sinalização, hardening e correção do rate limit de convites
  functions/turn/  # Edge Function: credenciais TURN temporárias
tests/          # db.mjs (harness PGlite), access.mjs, browser.mjs
src/            # servidor legado Rust (main.rs, desktop.rs)
launcher/       # launcher Windows (Rust, ícone embutido)
docs/           # runbook do dono da infraestrutura
```

# Deploy 100% grátis (R$0) — Telinha

Este guia publica o Telinha com **stack própria e gratuita**: seu projeto Supabase, seu GitHub Pages e (opcional) seu TURN. Nada depende do dono do repositório oficial (nathanlr1212) — o fork é autocontido.

## Custos

| Serviço | Para quê | Custo |
| --- | --- | --- |
| Supabase (plano Free) | Auth anônimo, banco, Realtime, edge function `turn` | R$0 |
| GitHub Pages | Hospedagem do site (repo público) | R$0 |
| GitHub Actions | Build do `Telinha.exe` + releases por tag | R$0 (repo público) |
| Metered Open Relay (opcional, recomendado) | TURN público grátis, 20 GB/mês | R$0 — cadastro por e-mail, sem VPS (ver seção 4A) |
| coturn em máquina própria (opcional) | TURN self-hosted | R$0 se você tiver um PC com IP público/IPv6 ou redirecionamento de portas (seção 4B) |
| Cloudflare Realtime TURN (opcional) | TURN gerenciado | 1.000 GB/mês grátis; depois US$0,05/GB — requer cartão (ver seção 4C) |
| STUN público | Fallback sem relay | R$0 (limitado) |

Contas necessárias: **um projeto Supabase que você controla** e **GitHub**. O fork não herda acesso ao Supabase do autor do repositório original: sem um projeto próprio com as migrations e a Edge Function publicadas, a versão hospedada não autentica nem cria salas. O Metered é opcional para TURN; Node.js 22+, Rust 1.88+ e Supabase CLI são necessários para os fluxos correspondentes de build e implantação.

## 1. Supabase (backend)

1. Crie um projeto em [supabase.com](https://supabase.com) no plano **Free** (ex.: região `sa-east-1`). Anote a **URL do projeto** (`https://SEU-REF.supabase.co`) e, em Settings → API, a **publishable key** (`sb_publishable_...`). Ambos são públicos.
   - Atenção: projetos Free são **pausados após ~1 semana sem uso**. Reative pelo painel quando voltar a testar; o banco e as migrações são preservados.
2. Habilite **Anonymous Sign-ins**: Authentication → Sign In / Providers → Anonymous → ativo.
3. Proteja contra abuso no dashboard: em Authentication → Rate Limits, limite sign-ins anônimos por hora. **Não habilite a proteção CAPTCHA ainda:** o cliente atual não exibe hCaptcha/Cloudflare Turnstile nem envia `captchaToken` em `signInAnonymously()`. Ativar CAPTCHA sem essa integração bloqueia o login anônimo. A integração do desafio precisa ser feita no frontend antes de ativar essa proteção.
4. Aplique as migrações de `supabase/migrations/` **em ordem de nome de arquivo** (cada arquivo é uma migração SQL completa; aplique cada uma uma única vez):
   - Pelo painel (sem CLI): SQL Editor → cole o conteúdo de cada arquivo, um por vez, na ordem, e execute.
   - Ou por CLI (opcional): `supabase login`, `supabase link --project-ref SEU-REF`, `supabase db push`.
   - Confira no painel: tabelas do esquema `telinha` (fora do exposto publicamente), políticas de RLS e o job `telinha-expire` (Cron habilitado).
5. Publique a edge function `turn` (precisa da CLI logada):
   ```powershell
   supabase functions deploy turn --project-ref SEU-REF
   ```
   E configure os **secrets** (Settings → Edge Functions → Secrets, ou `supabase secrets set`):
   - `SITE_ORIGIN` = URL **exata** do site, sem barra final (ex.: `https://felipinhobxd.github.io/Telinha`). A função rejeita chamadas de qualquer outra origem.
   - **Opção recomendada (grátis, sem VPS):** `METERED_TURN_API` (ver seção 4A).
   - **Opção coturn:** `COTURN_SECRET` e `COTURN_HOST` (ver seção 4B).
   - **Opção Cloudflare:** `TURN_KEY_ID` e `TURN_API_TOKEN` (ver seção 4C).
   - `SUPABASE_URL` e `SUPABASE_ANON_KEY` são injetados automaticamente pelo Supabase.
   - Sem nenhum dos pares acima a função responde 503 e o app segue **somente STUN** (limitado).
6. A função valida o usuário no Auth e usa o JWT do solicitante para validar sala e quota via RPC `public.telinha_room`. Credenciais TURN duram 10 minutos; o limite é 6 emissões por identidade por minuto.

## 2. Site no GitHub Pages (hospedagem)

1. No repo `felipinhobxd/Telinha`: **Settings → Pages → Source: GitHub Actions**. O Pages é adequado para o projeto pessoal/não comercial; os termos do GitHub restringem seu uso como hospedagem gratuita para software comercial como serviço (SaaS). Para oferecer o Telinha como serviço comercial, escolha outra hospedagem.
2. Em **Settings → Secrets and variables → Actions → Variables** (não secrets — são públicos), crie:
   - `SUPABASE_URL` = `https://SEU-REF.supabase.co` (sem barra final)
   - `SUPABASE_PUBLISHABLE_KEY` = `sb_publishable_...`
3. O workflow `pages.yml` (em `.github/workflows/`) roda `npm ci` + `npm run build` e publica `dist/`. Faça push na branch `main` ou `master` — o workflow monitora as duas. (Recomendado: renomeie a branch local com `git branch -m master main` e alinhe com o GitHub.)
4. Site no ar em: **https://felipinhobxd.github.io/Telinha/** — use esta URL exata como `SITE_ORIGIN` na edge function (seção 1.5) e como `TELINHA_SITE` (seção 3).
5. O build injeta CSP restringindo `connect-src` ao **seu** domínio `*.supabase.co`, por isso funciona sem mudança de código: o projeto Supabase próprio é o que o build já espera.

### Alternativas (também grátis)

- **Netlify**: crie o site a partir do repo; `netlify.toml` já define build `npm run build`, publish `dist` e os cabeçalhos de segurança (a CSP do documento é injetada no build). Variáveis de ambiente iguais às do passo 2.
- **Cloudflare Pages**: mesmo fluxo — build `npm run build`, output `dist`, variáveis `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY`.
- Qualquer opção exige que `SITE_ORIGIN` na edge function seja a URL final escolhida, sem barra final.

## 3. Launcher Windows (Telinha.exe)

1. Em **Settings → Secrets and variables → Actions → Variables**, crie `TELINHA_SITE` com a URL do seu site (a mesma do passo 2.4).
2. Para publicar: crie e envie uma tag `v*` (ex.: `git tag v2.0.0` + `git push origin v2.0.0`). O `build.yml` roda fmt/testes, compila o lançador e publica **`Telinha.exe`** na release da tag. A tag só é aceita com `TELINHA_SITE` válido (`https://...`, com ou sem subcaminho, ex.: `https://felipinhobxd.github.io/Telinha/`).
3. Build local (opcional):
   ```powershell
   npm ci
   node icons.mjs   # gera dist/telinha.ico (ícone embutido no exe)
   $env:TELINHA_SITE = 'https://felipinhobxd.github.io/Telinha/'
   cargo build --release --locked --manifest-path launcher/Cargo.toml
   # executável em launcher\target\release\telinha.exe
   ```
   O lançador embute a URL em tempo de compilação e abre Edge/Chrome em janela própria.

## 4. TURN grátis (atravessa CGNAT/4G e NAT restrito)

### 4A. Metered Open Relay — opção gratuita sem VPS (20 GB/mês)

O [Open Relay do Metered](https://www.metered.ca/tools/openrelay/) anuncia **20 GB de uso
TURN gratuito por mês** e oferece portas 80/443, TURN sobre TCP/TLS, STUN e credenciais
pela REST API. O payload WebRTC permanece criptografado ponta a ponta (DTLS-SRTP): o relay
encaminha os pacotes, mas não consegue decodificar o áudio/vídeo.

1. Confira os requisitos de cadastro e a cota exibida no dashboard do [Open Relay](https://dashboard.metered.ca/signup?tool=turnserver); planos e condições podem mudar.
2. No dashboard (Open Relay / TURN), copie a **URL da REST API de credenciais**
   (formato: `https://SEU-APP.metered.live/api/v1/turn/credentials?apiKey=...`).
3. Configure o secret `METERED_TURN_API` com essa URL (seção 1.5). A Edge Function
   revalida usuário/sala/quota e repassa os `iceServers` que a API devolve.

**Atenção à conta de tráfego:** o Metered contabiliza os dados retransmitidos nas duas
direções, entrada + saída combinadas ([explicação do dashboard](https://www.metered.ca/docs/turn-server-service/analytics-dashboard/)).
Para uma estimativa simples, cada 1 Mbps sustentado durante uma hora equivale a cerca de
0,45 GB. Com quatro espectadores usando 1–3 Mbps cada, o relay pode movimentar
aproximadamente 8–24 Mbps somando entrada e saída, ou **3,6–10,8 GB por hora**. Nesse
cenário, 20 GB representam cerca de **1,9–5,6 horas no mês**, não várias horas por semana.

O perfil `1080p/60` do Telinha permite até 12 Mbps de vídeo por espectador. Se os quatro
fluxos chegarem a esse limite e todos usarem TURN, o tráfego teórico combinado pode chegar
a aproximadamente **43,2 GB por hora**, antes de overhead. O bitrate real varia com a
captura e a rede; conexões P2P diretas não consomem a cota do relay. Monitore o uso no
dashboard e reduza a qualidade ou limite o tempo de transmissão quando necessário.


### 4B. coturn em máquina própria — R$0 (sem depender de ninguém)

Se você tem um PC com **IP público ou IPv6** (ou um roteador onde possa redirecionar
portas), rode o coturn nele de graça. Os arquivos e o passo a passo estão em
`deploy/coturn/` — **leia `deploy/coturn/LEIA-ME.md`** (o exemplo Oracle Cloud Always
Free lá é opcional; o compose funciona em qualquer máquina Linux com Docker). Depois,
configure nos secrets da edge function (seção 1.5):

- `COTURN_HOST` = hostname/IP público (ex.: `turn.seudominio.example` ou IP)
- `COTURN_SECRET` = segredo forte gerado por você (nunca vai para o frontend)

Abra as portas do coturn no roteador/firewall (3478/udp e 5349/tcp, mais o range de relay
definido no LEIA-ME). Precedência: com `COTURN_SECRET`+`COTURN_HOST` definidos, o coturn
vence sobre as outras opções.

### 4C. Cloudflare Realtime TURN — cota grátis, requer cartão

Verificado na documentação oficial em dez/2026 (preços reais, não estimativa):

- **STUN** (`stun.cloudflare.com`): grátis e ilimitado.
- **TURN** (`turn.cloudflare.com`): **US$0,05 por GB** de egress (dados do servidor TURN para o cliente), com **1.000 GB grátis por mês** compartilhados com o Realtime SFU. Para 4 amigos com uso ocasional, dificilmente se sai da cota — mas o self-serve **exige cadastrar forma de pagamento** (cartão), então não é "R$0 sem cartão". Monitore o consumo no painel.
- Se optar por esta via: crie uma chave TURN no painel Cloudflare (Realtime → TURN), pegue o `KEY_ID` e o `API_TOKEN`, e configure `TURN_KEY_ID` + `TURN_API_TOKEN` nos secrets (seção 1.5). A edge function já chama o endpoint oficial de geração de credenciais.
- Referência: [TURN Service](https://developers.cloudflare.com/realtime/turn/) · [FAQ e preços](https://developers.cloudflare.com/realtime/turn/faq/)

### 4D. Só STUN (sem custo, limitado)

Funciona sem configurar nada (o app já usa STUN público), mas **falha em CGNAT** (maioria das redes 4G/5G e algumas operadoras fixas) e em NAT simétrico. Sintoma típico: sala conecta entre PCs na mesma rede Wi-Fi, mas um dos lados em 4G não recebe vídeo. Solução: 4A, 4B ou 4C.

## 5. Testes locais (sem conta externa)

```powershell
npm ci          # instala dependências
npm test        # PGlite (Postgres local) + navegador (Edge/Chrome autodetectado); simula Auth, Realtime e TURN
cargo test --locked   # servidor legado (Rust)
```

`npm test` gera uma edição de teste com dados fictícios em `dist/` — **não** usa seu projeto Supabase. Para a versão hospedada real, reconstrua com as variáveis reais (`npm run build` com `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY` no ambiente).

## Troubleshooting

- **Sem vídeo em CGNAT/4G** — Sintoma: um participante em rede móvel (ou operadora fixa CGNAT) fica sem stream, ICE não completa. Causa: sem relay TURN, STUN sozinho não atravessa NAT restrito. Solução: configure Metered Open Relay (4A), coturn (4B) ou Cloudflare TURN (4C) e verifique `SITE_ORIGIN`/secrets. Teste em `edge://webrtc-internals`: candidates `relay` devem aparecer.
- **iOS Safari sem "Compartilhar tela"** — `getDisplayMedia` não existe no iOS: iPhone/iPad podem **assistir** (e instalar a PWA), mas não transmitir. Para transmitir, use Chrome/Edge em desktop ou Android.
- **PWA offline** — o service worker mantém a interface disponível sem internet, mas login, convites e novas conexões exigem rede. Se algo travar offline, reconecte e recarregue.
- **"Login falhou" / sign-in anônimo negado** — confira a disponibilidade do projeto, Anonymous Sign-ins e Authentication → Rate Limits. Se CAPTCHA foi ativado no Supabase, desative temporariamente: o frontend atual ainda não envia `captchaToken`.
- **Sala expira em ~3 minutos** — comportamento esperado: `telinha.rooms.expires` vence 3 minutos após a criação/última atualização. Conexão direta já ativa pode continuar até os participantes encerrarem; para retransmitir, crie nova sala.

## O que NÃO muda

- Nada depende do dono oficial (nathanlr1212) nem das contas Vercel/Supabase/Cloudflare dele: **o fork é autocontido** — você cria seu próprio projeto Supabase grátis e publica no seu GitHub.
- O código, as migrações e a edge function do repo são os mesmos; só os destinos (URL do Supabase, URL do site, secrets) são seus.
- Testes locais continuam sem conta externa (`npm test` + `cargo test --locked`).
- Custos: R$0 enquanto você usar os planos Free (Supabase Free, GitHub Pages/Actions em repo público, Metered Open Relay na cota gratuita de 20 GB/mês, ou coturn na sua máquina). Pontos de atenção: a pausa do Supabase Free por inatividade; a cota mensal do TURN escolhido (20 GB no Metered 4A; Cloudflare 4C tem 1.000 GB/mês, mas exige cartão); e o coturn 4B precisa de máquina com IP público/IPv6 e portas liberadas.

# Operações — checklist do dono da infraestrutura

Este documento separa o que já está **implementado e testado localmente** do que **depende de você** (dono das contas Supabase, hospedagem e TURN). Nada aqui exige secrets privados no frontend.

## 1. O que já está pronto no código (testado localmente)

- Migrations SQL em `supabase/migrations/` (aplicam em qualquer projeto novo, em ordem):
  - `20261221232322_telinha.sql` — salas, assentos, sinalização, quotas, RPC base.
  - `20261221232616_amigos.sql` — perfis, amizades, dispatcher.
  - `20261221233000_sinais_ack.sql` — **ACK de sinalização**: prefixos confirmados são removidos, o limite de 128 passa a valer para a fila **pendente**, índices e limpeza reforçados no cron.
  - `20261222000000_hardening.sql` — códigos de amigo com 16 símbolos sem ambiguidade, busca case-insensitive, quota anti-enumeração para `add`, comentários LGPD na exclusão de conta.
  - `20261223120000_rate_limit_invalid_friend_codes.sql` — mantém a quota de tentativas inválidas de códigos de amizade, sem deixar a exceção do PostgreSQL desfazer o contador.
- Cliente (`web/`): re-tentativa de sinais com deduplicação, restart ICE adiado durante negociação, reconstrução de conexão pelo anfitrião, qualidade automática por espectador, beacon de saída, exclusão de conta.
- Testes: `npm test` cobre migrations/RPC via PGlite e E2E simulado; `npm run test:concurrency` roda no CI contra PostgreSQL real: cinco sessões disputam aprovações e o teste também verifica a persistência da quota após dez códigos de amizade inválidos. `cargo test --locked`, clippy e fmt também rodam no CI.
- CI: `build.yml` (fmt/clippy/test, E2E do browser, launcher e release por tag `v*`) e `pages.yml` (deploy do site no GitHub Pages). As Actions externas são fixadas por SHA; Dependabot monitora workflows, npm e Cargo; o job de build do Pages não recebe permissões de deploy.
- PWA: o Service Worker só troca para a versão nova depois de armazenar HTML, JavaScript e CSS; manifesto/ícones são opcionais e uma instalação incompleta preserva o cache anterior.
- TURN Edge Function: a configuração Supabase é validada antes do upstream; o corpo HTTP é limitado em bytes durante a leitura; URLs de provedor precisam ser HTTPS; respostas ICE são validadas antes de chegar ao navegador.

## 2. Supabase (projeto de teste dedicado)

1. Crie um projeto; em **Authentication → Providers**, habilite *Anonymous sign-ins* e configure limites de cadastro.
2. **Realtime → Settings**: desative canais públicos. As políticas de `realtime.messages` vêm das migrations (canal privado por identidade).
3. Vincule e aplique as migrations:
   ```powershell
   supabase login
   supabase link --project-ref <ref-do-seu-projeto>
   supabase migration list          # confira o estado antes
   supabase db push --dry-run       # revise o SQL que será aplicado
   supabase db push
   ```
4. Confirme no painel: job `telinha-expire` (cron, a cada minuto), esquema `telinha` **fora** dos esquemas expostos na API, função `public.telinha_room` executável apenas por `authenticated`.
5. Configure limites de API e de cadastro anônimo (Dashboard → Settings → API / Authentication), monitore o uso de Realtime e acompanhe criação anônima anormal. As quotas da aplicação são por UID: elas reduzem abuso por conta, mas **não** impedem sozinhas automação que crie várias contas anônimas.
6. Não habilite CAPTCHA no Auth sem integrar o token no cliente e no fluxo de autenticação. A interface atual não envia `captchaToken`; ativar a exigência no painel sem essa integração pode impedir novos logins anônimos.

## 3. Hospedagem do frontend

- **GitHub Pages** (recomendado; `.github/workflows/pages.yml`): no repo, **Settings → Pages → Source: "GitHub Actions"**. Cadastre as variáveis em *Settings → Secrets and variables → Actions → Variables*: `SUPABASE_URL` (https://REF.supabase.co, sem barra final) e `SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`). O site roda em subcaminho (`/Telinha/`); o build gera paths relativos.
- **Alternativas**: Netlify (`netlify.toml`), Cloudflare Pages (build `npm run build`, output `dist`) e Vercel (`vercel.json`). Nenhuma depende da conta do dono do fork.
- Em qualquer hospedagem, defina `SITE_ORIGIN` na edge function como a URL final exata (sem barra final) e, para o launcher, `TELINHA_SITE` com a mesma URL.
- Nunca configure secrets do TURN nem chaves de serviço no frontend.

## 4. TURN (opções)

1. **coturn (Modo A)**: secrets `COTURN_SECRET` + `COTURN_HOST`. Guia passo a passo em `deploy/coturn/LEIA-ME.md`.
2. **Metered Open Relay (Modo M, recomendado)**: secret `METERED_TURN_API` (URL da REST API de credenciais do dashboard Metered). Detalhes em `DEPLOY-GRATIS.md`, seção 4A.
3. **Cloudflare TURN (Modo B)**: secrets `TURN_KEY_ID` + `TURN_API_TOKEN`. Detalhes em `DEPLOY-GRATIS.md`, seção 4C.

Comportamento implementado na edge function `turn`: JWT validado contra Auth, autorização revalidada no banco (op `turn`), 6 emissões/minuto por identidade, TTL de 10 min; o cliente renova as credenciais 2 min antes de expirar, sem tocar em conexões existentes; 429 do provedor vira indisponibilidade temporária. A função também exige `SUPABASE_URL` HTTPS e `SUPABASE_ANON_KEY`, exige HTTPS para Metered, limita o corpo da requisição a 256 bytes e recusa respostas ICE com esquema, credenciais ou tamanho inválidos.

## 5. Validação que exige infraestrutura real (checklist manual)

- Conexão via **relay TURN de verdade** (confirme em `edge://webrtc-internals` que o par selecionado é `relay`). Os testes automatizados validam geração, autenticação, quotas, formato de URLs e contratos das respostas dos provedores com mocks, mas não conseguem provar conectividade UDP/TCP/TLS, NAT traversal ou consumo de banda do serviço real.
- **ICE restart trocando de rede** durante a transmissão (Wi-Fi → cabo/hotspot) — o vídeo deve voltar sem criar nova sala.
- **Áudio estéreo da tela** chegando ao espectador.
- Queda da API (bloquear rede por ~1 min) com retomada da sinalização.
- Limite de 4 espectadores com aprovações simultâneas: o job `concurrency` cobre cinco sessões PostgreSQL independentes; repetir no projeto real após aplicar as migrations.
- Expulsão corta o vídeo imediatamente; recusa permite nova tentativa.

## 6. Exclusão de contas (LGPD)

- **Self-service**: "Apagar meu perfil e dados" remove perfil, amizades, salas próprias, assentos e filas de quota no ato, e notifica os amigos.
- **Purge administrativo da identidade anônima**: a linha em `auth.users` não pode ser apagada via SQL comum. Para purgar de verdade (opcional, backend confiável apenas):

```bash
# com a service key, NUNHUM no frontend:
curl -X DELETE "https://REF.supabase.co/auth/v1/admin/users/{UID}" \
  -H "Authorization: Bearer <SERVICE_KEY>" \
  -H "apikey: <SERVICE_KEY>"
```

O `on delete cascade` remove o resto. Sem o purge, resta apenas um uid opaco sem dados pessoais.

## 7. Purge de dados residuais

O job `telinha-expire` já executa a cada minuto: sinais com mais de 30 min, salas expiradas, assentos (pending/approved) e quotas antigas. Verificação manual após ativar:

```sql
select count(*) from telinha.signals where created_at < now() - interval '30 minutes';  -- deve cair a 0
select count(*) from telinha.rooms where expires <= now();                              -- deve cair a 0
```

## 8. Monitoramento mínimo

- Supabase: uso de Realtime (mensagens/min), linhas em `telinha.signals`, execuções do cron.
- TURN: consumo (por exemplo, no dashboard Metered) e respostas 429/502 da edge function `turn`.
- Frontend: taxa de erros "Falha na comunicação entre os PCs" (indicador de TURN/NAT).

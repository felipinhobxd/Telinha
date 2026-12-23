# TURN self-hosted (coturn) — 100% grátis, R$0

Por que: sem TURN, o compartilhamento de tela do Telinha **quebra atrás de NAT
simétrico / CGNAT** (o padrão em 4G e muitas redes domésticas). A edge function
`turn` do Telinha suporta três modos; este é o **MODO A** (coturn próprio), que
não depende de cartão de crédito nem de serviços pagos:

| Modo | Como | Custo |
|---|---|---|
| **A — coturn** (este guia, tem precedência) | Secrets `COTURN_SECRET` + `COTURN_HOST` | R$0 |
| M — Metered Open Relay (sem VPS) | Secret `METERED_TURN_API` | R$0 (20 GB/mês) |
| B — Cloudflare TURN | Secrets `TURN_KEY_ID` + `TURN_API_TOKEN` | cota grátis (cadastro requer cartão) |

## Arquivos desta pasta

- `turnserver.conf` — configuração do coturn (comentada, com segurança já ajustada).
- `docker-compose.yml` — sobe o coturn com `network_mode: host`.
- `.env.example` — modelo do `.env` com o segredo compartilhado.

## 1. Escolha a máquina (R$0)

Funciona em **qualquer máquina Linux com Docker** que tenha IP público/IPv6 ou permita
redirecionamento de portas — um PC seu, de um amigo, ou um VPS. Este guia usa como exemplo
o **Oracle Cloud "Always Free"**: até **2 OCPU ARM + 12 GB de RAM** e 200 GB de
armazenamento em bloco elegível, para sempre, na região home da conta. Consulte os
[limites oficiais do Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
pois a disponibilidade de capacidade varia por região.
(⚠️ o cadastro Oracle costuma pedir cartão para verificação de identidade — sem ele, use
uma máquina própria). Escolha Ubuntu 22.04/24.04 (aarch64). A imagem oficial
`coturn/coturn` tem build **arm64**.
  - ⚠️ A Oracle pode **recuperar instâncias Always Free ociosas**. A regra oficial considera
    CPU no percentil 95, uso de rede e, nas formas A1, memória, todos abaixo de 20% durante
    um período de 7 dias. Consulte os [critérios de recuperação](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm#Idle_Compute_Instances).
- Ou qualquer VPS gratuito/barato com **IP público** (não pode estar atrás de CGNAT).

## 2. Suba o coturn

```bash
# no VPS
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
git clone https://github.com/felipinhobxd/Telinha.git
cd Telinha/deploy/coturn

# segredo forte (hex — também é seguro para o entrypoint do contêiner)
openssl rand -hex 32          # 1) copie para .env (COTURN_SECRET)
                              # 2) GUARDE: o mesmo valor vai para o Supabase
cp .env.example .env && nano .env

# (opcional) ajuste realm em turnserver.conf — não precisa resolver em DNS
sudo docker compose up -d
sudo docker logs -f telinha-coturn   # deve logar "Listening" nas portas 3478/5349
```

O segredo vem do `.env` pela linha de comando do compose; **não** descomente
`static-auth-secret` no `turnserver.conf` ao usar o compose (o coturn soma todos os
segredos informados — dois valores válidos abririam brecha para forjar credenciais).

O IP público é detectado automaticamente via DNS (`detect-external-ip`), o que
funciona inclusive no Oracle Cloud (NAT 1:1). Para fixar manualmente, use
`REAL_EXTERNAL_IP` no `docker-compose.yml`.

## 3. Abra o firewall (o passo que mais gente esquece)

Portas necessárias (**TCP e UDP**, exceto onde indicado):

| Porta | Uso |
|---|---|
| `3478` tcp+udp | TURN (sem TLS) |
| `5349` tcp+udp | TURNS (TLS/DTLS) |
| `49160-49300` tcp+udp | relay de mídia (`min-port`/`max-port` do conf) |

- **Oracle Cloud**: Security List (ou NSG) da VCN → regras *Ingress* para as portas acima.
- **Firewall do sistema operacional** (Ubuntu da Oracle já vem travado!):

```bash
sudo iptables -I INPUT -p tcp --dport 3478 -j ACCEPT
sudo iptables -I INPUT -p udp --dport 3478 -j ACCEPT
sudo iptables -I INPUT -p tcp --dport 5349 -j ACCEPT
sudo iptables -I INPUT -p udp --dport 5349 -j ACCEPT
sudo iptables -I INPUT -p tcp --dport 49160:49300 -j ACCEPT
sudo iptables -I INPUT -p udp --dport 49160:49300 -j ACCEPT
sudo netfilter-persistent save     # persiste entre reboots
```

Se a máquina usa **IPv6**, repita as regras com `ip6tables` (e libere IPv6 no Security
List/NSG, se houver). Teste rápido (de fora do VPS): `nc -vz <IP_DO_VPS> 3478` deve conectar.

## 4. (Recomendado) TLS na 5349 — precisa de um domínio grátis

Navegadores preferem `turns:`. Sem certificado, só `turn:3478` funciona (já resolve
a maioria dos casos; dá para ativar TLS depois).

1. Domínio grátis (ex.: DuckDNS) apontando A/AAAA para o IP do VPS.
2. `sudo apt install certbot && sudo certbot certonly --standalone -d turn.seudominio.duckdns.org`
3. Copie `fullchain.pem`/`privkey.pem` para `./certs/` (essa pasta, `*.pem` e `*.key`
   já estão no `.gitignore` — nunca comite a chave privada), descomente `cert=`/`pkey=`
   no `turnserver.conf` e o volume `./certs:/etc/coturn/certs:ro` no `docker-compose.yml`.
4. `sudo docker compose up -d` (renove com o certbot e reinicie o contêiner).

## 5. Configure os Secrets no Supabase (conta grátis própria)

No Dashboard do SEU projeto: **Project Settings → Edge Functions → Secrets**
(ou CLI: `supabase secrets set COTURN_SECRET=... COTURN_HOST=...`):

| Secret | Valor |
|---|---|
| `COTURN_SECRET` | o mesmo hex do `.env` do VPS |
| `COTURN_HOST` | IP público (IPv4 ou IPv6) **ou** domínio do VPS (ex.: `203.0.113.10` ou `turn.seudominio.duckdns.org`) — sem `https://`, sem porta |

Pronto: a edge function passa a gerar credenciais **localmente** (username
`<exp>:<userId>`, password HMAC-SHA1), sem chamar nenhum serviço externo, e o app
usa `turn:<host>:3478` + `turns:<host>:5349` com credenciais de ~10 minutos.

## 6. Teste de ponta a ponta

1. Abra o Telinha em duas redes diferentes (ex.: notebook no Wi-Fi, celular no 4G).
2. Compartilhe a tela — se o vídeo conectar, o TURN está agindo.
3. Diagnóstico: em `chrome://webrtc-internals`, veja o par selecionado
   (`candidate-type: relay` = passou pelo TURN).
4. Teste isolado do servidor: página *Trickle ICE*
   (https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/) usando
   `turn:<host>:3478` com username/credential gerados manualmente:

```bash
# gere uma credencial de teste (mesma fórmula da edge function)
EXP=$(( $(date +%s) + 600 )); USERID=teste
USER="$EXP:$USERID"
PASS=$(printf '%s' "$USER" | openssl dgst -sha1 -hmac "<COTURN_SECRET>" -binary | base64)
echo "username=$USER"; echo "credential=$PASS"
```

## Notas de segurança

- Segredo **forte e único**; o `.gitignore` já cobre `.env`, `certs/`, `*.pem` e `*.key` — nunca comite segredos.
- O conf já inclui: credenciais efêmeras (10 min), `denied-peer-ip` para faixas
  privadas/reservadas (IPv4 e IPv6), `no-multicast-peers`, TLS ≥1.2, `no-cli`, quotas e faixa de
  portas de relay reduzida (em vez do default 49152-65535).
- Mantenha o relógio do VPS sincronizado (`timedatectl status` / NTP): as credenciais
  expiram em 10 min — um relógio atrasado/adiantado invalida todas as emissões.
- O segredo nunca trafega para o cliente: só o username e o HMAC-SHA1 derivado.
- Se suspeitar de abuso, reduza `total-quota`/`user-quota` no conf e reinicie.

## Custo total: R$0

- Máquina própria ou VPS (Oracle Always Free é só um exemplo): R$0 · Docker/coturn: software livre · Supabase free tier: R$0
- Único custo potencial: domínio próprio para TLS — **opcional** (DuckDNS é grátis).

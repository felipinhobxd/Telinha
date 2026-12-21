# Telinha

Compartilhamento de tela para até quatro amigos, com WebRTC e áudio opcional. A edição hospedada está em validação. A versão portátil 1.1 continua disponível para Windows.

[Repositório](https://github.com/nathanlr1212/Telinha) · [Versões publicadas](https://github.com/nathanlr1212/Telinha/releases) · [Pacote 1.1 para Windows](https://github.com/nathanlr1212/Telinha/releases/download/v1.1.0/Telinha-Windows-x64.zip)

## Usar a edição hospedada

1. Escolha um nome e, se quiser, uma foto. A sessão anônima fica vinculada ao navegador e ao domínio. Limpar os dados do site ou trocar de aparelho cria outra identidade. Nomes podem se repetir. Confira o código antes de aceitar um pedido.
2. Em **Amigos**, copie seu código e passe a alguém de confiança. O pedido aparece na lista da outra pessoa. Amigos aceitos conseguem ver a sala ativa e pedir entrada.
3. Clique em **Compartilhar tela**, selecione a fonte e habilite o áudio quando disponível. Envie o convite ou peça ao amigo para abrir a sala pela lista. Aprove ou recuse cada pedido. **Expulsar** corta a conexão e bloqueia a mesma identidade nessa sala.
4. Ajuste a qualidade durante a transmissão. O upload estimado considera um fluxo por pessoa e 15% de margem. O navegador ajusta resolução e FPS à capacidade disponível. Com a tela parada, os FPS podem cair.
5. Para instalar a PWA, use a opção de instalação no Edge ou Chrome. No iPhone, abra no Safari e use Compartilhar → Adicionar à Tela de Início. O cache mantém a interface disponível offline. Login, convites e novas conexões exigem internet.

## Preparar um ambiente de teste

Requisitos: Node.js 22+, Rust 1.88+, Supabase CLI e Edge para os testes de navegador. Use projetos separados de produção. Confirme custos e autorizações antes de ativar serviços pagos ou publicar uma versão.

### Supabase

- Em um projeto dedicado, habilite login anônimo em Authentication, configure limites de cadastro e desative o acesso público aos canais do Realtime. Ative o Cron. Mantenha o esquema telinha fora da lista de esquemas expostos. A API usa a função public.telinha_room com RLS nas tabelas e acesso por identidade.
- Execute `supabase login`, `supabase link --project-ref <ref-de-teste>` e confira `supabase migration list`. Revise `supabase db push --dry-run` e aplique as duas migrações em ordem com `supabase db push`. Confira no painel as políticas de realtime.messages e o job telinha-expire.
- Cada sessão escuta uma caixa privada. A transação grava a sinalização e envia um aviso Realtime. O cliente busca apenas sinais autorizados, inclusive após perder um aviso. Após três minutos sem atualizações a sala expira. Uma conexão direta ativa pode continuar até os participantes encerrarem.
- [Autenticação anônima](https://supabase.com/docs/guides/auth/auth-anonymous) · [Autorização Realtime](https://supabase.com/docs/guides/realtime/authorization)

### Vercel

Use a raiz do repositório e o preset Other. O comando `npm ci` instala as dependências, `npm run build` empacota web/ em dist/ e vercel.json define os cabeçalhos. Configure no escopo Preview somente SUPABASE_URL (https://REF.supabase.co, sem barra final) e SUPABASE_PUBLISHABLE_KEY (sb_publishable_...). Ambos são públicos. O build restringe as conexões do documento ao domínio do projeto e ao respectivo WebSocket.

Confira o projeto vinculado com `vercel project inspect`. Depois de validar a equipe e o destino, use `vercel deploy` para preview. Use um domínio de teste estável para preservar as sessões. Não configure segredos do TURN nem chaves de serviço no frontend.

### Cloudflare TURN

Crie uma chave TURN de teste somente após conferir preço e limites. No painel de secrets das Edge Functions configure TURN_KEY_ID, TURN_API_TOKEN e SITE_ORIGIN (origem HTTPS exata da prévia, sem barra final). Execute `supabase functions deploy turn` no projeto de teste. A função valida o usuário no Auth e usa o JWT do solicitante para validar sala e quota no banco. Credenciais temporárias duram dez minutos. O limite é de seis emissões por identidade por minuto. Credenciais emitidas podem permanecer válidas até expirar. Monitore também o consumo da conta.

[Credenciais Cloudflare](https://developers.cloudflare.com/realtime/turn/generate-credentials/)

### Windows e releases

Na raiz, rode `npm ci` e `node icons.mjs`. No PowerShell, defina `$env:TELINHA_SITE = 'https://dominio-de-teste.example'` com o domínio real e execute `cargo build --release --locked --manifest-path launcher/Cargo.toml`. O lançador usa Edge ou Chrome em janela própria e inclui o ícone e a URL pública. Em caso de configuração ausente, mostra uma mensagem.

Configure a variável de repositório TELINHA_SITE no GitHub após validar a hospedagem. O fluxo em .github/workflows/build.yml publica Telinha.exe em Releases apenas ao enviar uma tag v*. Crie a tag apenas após aprovação de produção. O servidor Rust na raiz e o conector legado permanecem durante a transição. Para testar o legado, use `cargo run --locked -- --server` e abra http://localhost:8787. Os perfis e a moderação pertencem à edição hospedada.

## Verificação

- `cargo test --locked` cobre o servidor legado.
- `npm test` compila uma edição de teste com dados fictícios em dist/. O teste roda PostgreSQL local via PGlite, simula Auth, Realtime e TURN e verifica conexões WebRTC no Edge. Antes de hospedar, reconstrua com as variáveis reais da prévia.
- No ambiente de teste, confira em dois PCs de redes diferentes a recuperação ICE, o envio de áudio estéreo, o corte após expulsão, a recusa de acesso antes da aprovação, o limite de quatro, a expiração das salas e uma conexão usando relay. Verifique o codec e o tráfego em edge://webrtc-internals.
- Confira o aviso ao recarregar, a instalação e a tela cheia no iPhone. O navegador controla a exibição da confirmação, especialmente em dispositivos móveis.

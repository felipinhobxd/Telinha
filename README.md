# Telinha

Compartilhe a tela, uma janela ou uma aba com até quatro amigos. O servidor em Rust abre uma janela de aplicativo usando o Edge ou Chrome instalado no Windows. Quem assiste entra pelo navegador.

## [Baixar para Windows x64](https://github.com/nathanlr1212/Telinha/releases/latest/download/Telinha-Windows-x64.zip)

1. Extraia o ZIP e abra **Telinha.exe**. Deixe o cloudflared.exe na mesma pasta.
2. Ative **Convite pela internet** e aguarde a confirmação. Essa opção cria um endereço público temporário via Cloudflare.
3. Clique em **Compartilhar tela**. Escolha a fonte e habilite o áudio no seletor quando disponível.
4. Copie o convite e envie aos amigos. Qualquer pessoa com o convite pode assistir enquanto houver vaga. Clique em **Encerrar** para fechar a sala. Desligar o convite pela internet também encerra a transmissão.

O [executável avulso](https://github.com/nathanlr1212/Telinha/releases/latest/download/Telinha.exe) usa o cloudflared disponível no PATH ou ao lado do app. O pacote completo inclui o [cloudflared 2026.12.2](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.2) e sua licença.

## Qualidade

O padrão é até 1080p a 60 FPS. Mude a qualidade durante a transmissão sem trocar de convite. A barra mostra as resoluções e os FPS observados e a soma das taxas de vídeo em Mbps. Os valores variam com o movimento na tela, a rede e o hardware. Cada espectador recebe um fluxo WebRTC separado. Se a conexão pesar, tente 720p a 60 FPS ou 720p a 30 FPS. O túnel transporta a página e a sinalização. Redes que bloqueiam conexões diretas podem exigir um retransmissor TURN. Configure ICE_SERVERS com uma lista JSON de servidores ICE e credenciais temporárias apropriadas para o navegador.

## Compilar

Com Rust estável, execute `cargo run --release --locked`. Para hospedagem própria, use `cargo run --release --locked -- --server` atrás de um proxy HTTPS. O servidor usa 127.0.0.1 na porta 8787 por padrão. As variáveis BIND e PORT permitem alterar o endereço em modo servidor.

# TelaLink em Rust

Compartilhe uma tela, janela ou aba com até quatro amigos pelo mesmo convite. O executável Rust cuida das salas e da sinalização. O Edge ou Chrome captura, codifica e transmite o vídeo por WebRTC. Quem recebe o convite só precisa do navegador.

## Testar no Windows

Abra a aba **Actions** do GitHub, selecione uma execução bem-sucedida e baixe o artefato **TelaLink-Windows**. Extraia o ZIP e execute **Iniciar.bat**. A interface abre em http://localhost:8787. Se o Windows usar outro navegador por padrão, você também pode abrir esse endereço no Chrome ou Edge. Clique em **Compartilhar tela** e copie o convite. Para um teste local, abra o convite em outra janela.

Se você baixou apenas o código-fonte, instale o Rust e a toolchain do Windows. Na pasta do projeto, execute:

    cargo run --release --locked

## Convidar amigos pela internet

1. Rode o TelaLink no seu PC.
2. Instale o [cloudflared oficial](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) e execute **Abrir-para-amigos.bat**.
3. Abra no seu navegador o endereço HTTPS exibido pelo túnel. Inicie a transmissão por essa página e mande aos amigos o convite gerado pelo TelaLink.
4. Mantenha as duas janelas abertas. O endereço temporário deixa de valer quando o túnel é encerrado. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

Se tiver hospedagem, encaminhe a raiz de um domínio HTTPS para o servidor. As variáveis PORT e BIND definem onde ele escuta. A variável ICE_SERVERS aceita uma lista JSON de servidores ICE. Configure TURN quando os navegadores precisarem de um retransmissor para estabelecer a conexão. Use credenciais próprias para clientes, pois o navegador recebe essa configuração.

## Qualidade

O padrão é até **1080p a 60 FPS**. Cada amigo recebe um fluxo separado, então o uso de upload aumenta conforme entram pessoas. Se houver engasgos, reinicie a transmissão em **720p a 60 FPS** ou **720p a 30 FPS**. O áudio da tela depende da fonte e do navegador. [Captura de tela no navegador](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)

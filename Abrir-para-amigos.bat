@echo off
cd /d "%~dp0"
where cloudflared >nul 2>nul
if errorlevel 1 (
  echo Instale o cloudflared oficial e abra este arquivo novamente:
  echo https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/
  pause
  exit /b 1
)
echo Deixe o Iniciar.bat rodando em outra janela.
echo Abra a URL HTTPS exibida abaixo para comecar a compartilhar.
echo O convite gerado nessa pagina pode ser aberto em outro PC.
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787
pause

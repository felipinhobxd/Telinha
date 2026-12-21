@echo off
setlocal
cd /d "%~dp0"
if exist telalink.exe (
  telalink.exe --abrir
) else (
  where cargo >nul 2>nul
  if errorlevel 1 (
    echo Baixe o pacote Windows na aba Actions do GitHub ou instale o Rust.
    pause
    exit /b 1
  )
  cargo run --release --locked -- --abrir
)
pause

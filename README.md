# Concordio

Um clone leve do Discord feito para rodar como **site** e **app desktop**, com login, servidores, canais de texto e voz, lista de amigos, mensagens diretas (DMs), chamadas de voz e transmissão de tela via WebRTC.

## Stack Leve
- **Backend:** Python 3.12 + FastAPI + WebSockets + SQLite
- **Frontend:** HTML5 / CSS3 (paleta oficial do Discord) / JavaScript (SPA modular sem build pesado) + WebRTC
- **Desktop App:** Launcher leve via `pywebview` / modo App (PWA)

## Como rodar localmente
```powershell
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python run.py
```
Acesse `http://localhost:8000` no navegador ou execute `python desktop/app.py` para abrir como aplicativo desktop.

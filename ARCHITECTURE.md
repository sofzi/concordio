# Sherex — Mapa da Arquitetura e Código

Guia rápido de consulta para localizar qualquer módulo, rota, evento ou componente sem precisar abrir todos os arquivos.

---

## 1. Estrutura de Pastas

- `run.py` — Ponto de entrada web (`uvicorn backend.main:app`).
- `render.yaml` / `Procfile` / `runtime.txt` — Configuração de deploy no Render/Railway (`Python 3.12.8`).
- `requirements.txt` — Dependências Python (`pywebview` restrito a `win32`).
- `desktop/app.py` — App desktop leve (`pywebview`).
- `tests/test_smoke.py` — Testes integrados de API, segurança, limpeza e WebSocket.
- `.github/workflows/ci.yml` — GitHub Actions CI rodando `test_smoke.py` a cada push/PR na `main`.
- `.local_tests/` — Pasta ignorada no Git para scripts temporários de teste.

---

## 2. Backend (`backend/`)

- **`backend/db.py`**
  - `get_database_url()` / `_get_pg_pool()`: Pool de conexões `psycopg_pool.ConnectionPool` para Neon PostgreSQL (`prepare_threshold=0`), ou SQLite (`sherex.db`) localmente.
  - `db_session()`: Context manager com `commit`/`rollback`.
  - `init_db()`: Tabelas `users`, `friendships`, `servers`, `server_members`, `channels`, `messages`, `dm_messages`, `message_reactions` + migrações `ALTER TABLE`.
- **`backend/auth.py`**
  - `hash_password()` / `verify_password()`: `bcrypt` com corte seguro em 72 bytes UTF-8.
  - `create_access_token()` / `decode_token()`: JWT `HS256` com `iss: "sherex"` e `type: "access"`.
  - `get_user_by_id()` / `invalidate_user_cache()`: Cache em memória (60s) para evitar ida ao banco a cada requisição.
- **`backend/security.py`**
  - `SlidingWindowRateLimiter` (`rate_limiter`): Limites por IP/usuário em auth, mensagens, amizades, uploads e WebSocket.
  - `SecurityHeadersMiddleware`: `CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`.
  - `ALLOWED_UPLOAD_EXTENSIONS` / `MAX_UPLOAD_BYTES` (10 MB) / `validate_hex_color()`.
- **`backend/schemas.py`**
  - Schemas Pydantic para registro, login, perfil, servidor, canal, cargo/membro, transferência de posse, mensagens e reações.
- **`backend/ws_manager.py`**
  - `ConnectionManager` (`manager`): Mapa de sockets por usuário, salas de voz (`voice_rooms`, `user_voice_channel`), broadcast por usuário/lista.
- **`backend/main.py`**
  - **Middlewares:** `SecurityHeadersMiddleware` + `GZipMiddleware`.
  - **Auth:** `POST /api/auth/register`, `POST /api/auth/login`, `GET/PATCH /api/auth/me` (remove avatar antigo ao trocar).
  - **Amigos & DMs:** `GET /api/friends`, `POST /api/friends/request`, `POST /api/friends/{id}/accept`, `DELETE /api/friends/{id}`, `GET/POST /api/dms/{id}/messages` (com `?before=` e `?limit=`), `GET /api/dms/{id}/messages/search`, `PATCH/DELETE /api/dms/{id}/messages/{msg_id}`.
  - **Servidores & Canais:** `GET/POST /api/servers`, `PATCH /api/servers/{id}`, `POST /api/servers/join`, `POST /api/servers/{id}/leave`, `POST /api/servers/{id}/transfer`, `PATCH/DELETE /api/servers/{id}/members/{uid}`, `POST /api/servers/{id}/channels`, `PATCH/DELETE /api/servers/{id}/channels/{ch_id}`.
  - **Mensagens, Fixadas & Reações:** `GET/POST /api/channels/{id}/messages` (com `?before=`), `GET /api/channels/{id}/messages/search`, `PATCH/DELETE /api/channels/{id}/messages/{msg_id}`, `GET /api/channels/{id}/pins`, `POST /api/channels/{id}/messages/{msg_id}/pin`, `POST /api/messages/{msg_id}/reactions`.
  - **Limpeza automática:** `delete_upload_file()`, `prune_channel_messages()`, `prune_dm_messages()` (mantém até `SHEREX_MAX_MESSAGES=300` mensagens não fixadas).
  - **Mídia & WebRTC:** `POST /api/upload` (Cloudinary se `CLOUDINARY_URL` existir, senão `/uploads/`), `GET /api/rtc/config` (STUN + `TURN_URL`).
  - **WebSocket (`/ws`):** `ping`/`pong`, `typing`, `voice_join` (canais e `dm:id1:id2`), `voice_leave`, `voice_state`, `rtc_signal`, `dm_call_signal`.
  - **Rotas SPA:** `/`, `/app`, `/login` servem `frontend/index.html` com `no-cache`.

---

## 3. Frontend (`frontend/`)

- **`frontend/index.html`** — Estrutura da Homepage (`#landing-screen`), Auth (`#auth-screen`), App (`#app-shell` com `#left-drawer`, `#main-area`, `#members-sidebar`, `#mobile-bottom-nav`), `#fullscreen-settings`, `#modal-overlay` e `#context-menu`. *(Bump `?v=...` ao alterar CSS/JS).*
- **`frontend/css/discord.css`** — Paleta oficial Discord (`#1E1F22`, `#2B2D31`, `#313338`, `#5865F2`), Markdown, popovers, lightbox, skeletons, layout responsivo mobile (`<= 768px`) e Homepage.
- **`frontend/js/icons.js`** — Biblioteca de ícones SVG monocromáticos estilo Discord.
- **`frontend/js/sounds.js`** — Efeitos sonoros sintetizados via Web Audio API (`join`, `leave`, `mute`, `unmute`, `message`, `ring`).
- **`frontend/js/api.js`** — Cliente REST com Bearer token e `err.status` (só desloga em `401`).
- **`frontend/js/rtc.js`** — `RtcManager`: WebRTC P2P mesh, presets de live (`720p30`..`1080p60`), webcam, volume 0–200% via `GainNode`, dispositivos de áudio e Push-to-Talk.
- **`frontend/js/state.js`** — Estado global (`state`), registro de callbacks (`ui`), instância WebRTC (`rtc`), `wsSend` e helpers de formatação/Markdown/gavetas/modais.
- **`frontend/js/ui_voice.js`** — Salas de voz, chamada privada DM (`startDmCall`, `openIncomingCallModal`), webcam, transmissão de tela e controles de áudio.
- **`frontend/js/ui_settings.js`** — Telas separadas de Configurações de Usuário (`openSettingsModal`), Configurações do Servidor (`openServerSettingsModal`) e popover de perfil (`toggleProfilePopover`).
- **`frontend/js/app.js`** — Controlador SPA: roteamento (`/`, `/login`, `/app`, `?invite=`), UI otimista `0ms`, cache de canais, reconexão WS + auto-rejoin de voz, busca (`Ctrl+F`), dropdown/context menu e card de perfil.

---

## 4. Variáveis de Ambiente (Render)

- `DATABASE_URL` — Connection string PostgreSQL do Neon.
- `SHEREX_SECRET` — Chave secreta JWT.
- `CLOUDINARY_URL` — `cloudinary://api_key:api_secret@cloud_name` (imagens persistentes).
- `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` — *(Opcional)* Servidor TURN para calls em redes restritas.
- `SHEREX_MAX_MESSAGES` — *(Opcional, padrão `300`)* Limite de mensagens mantidas por canal/DM.

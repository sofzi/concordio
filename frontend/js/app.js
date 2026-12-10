import { api, getToken, setToken } from "./api.js";
import { RtcManager } from "./rtc.js";

const state = {
  user: null,
  servers: [],
  friendsData: { friends: [], incoming: [], outgoing: [] },
  viewMode: "home", // "home" | "server"
  homeTab: "online", // "online" | "all" | "pending" | "add"
  activeServerId: null,
  activeChannelId: null,
  activeDmUserId: null,
  messages: [],
  showMembers: true,
  muted: false,
  deafened: false,
  voiceChannelId: null,
  voiceStageMinimized: false,
  typingUsers: new Map(), // key -> { name, timeout }
  ws: null,
  isRegisterMode: false,
};

const rtc = new RtcManager({
  onScreenStreamsChanged: () => renderVoiceStage(),
  onSpeakingChanged: (speaking) => {
    wsSend({ type: "voice_state", speaking });
  },
  sendSignal: (targetUserId, signalType, data) => {
    wsSend({
      type: "rtc_signal",
      target_user_id: targetUserId,
      channel_id: state.voiceChannelId,
      signal_type: signalType,
      data,
    });
  },
});

// ---------- Utilities ----------

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str = "") {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function initials(name = "?") {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0] || "")
    .join("")
    .toUpperCase() || "?";
}

function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function openModal(html) {
  $("modal-box").innerHTML = html;
  $("modal-overlay").classList.remove("hidden");
}

function closeModal() {
  $("modal-overlay").classList.add("hidden");
  $("modal-box").innerHTML = "";
}

$("modal-overlay").addEventListener("click", (e) => {
  if (e.target === $("modal-overlay")) closeModal();
});

// ---------- WebSocket ----------

function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function connectWebSocket() {
  const token = getToken();
  if (!token) return;
  if (state.ws) {
    state.ws.close();
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  state.ws = ws;

  ws.onmessage = async (ev) => {
    const data = JSON.parse(ev.data);
    await handleWsEvent(data);
  };

  ws.onclose = () => {
    if (getToken() && state.user) {
      setTimeout(connectWebSocket, 2500);
    }
  };
}

async function handleWsEvent(data) {
  switch (data.type) {
    case "presence_update": {
      const u = data.user;
      if (state.user && u.id === state.user.id) {
        state.user = u;
        renderUserPanel();
      }
      for (const srv of state.servers) {
        const idx = srv.members.findIndex((m) => m.id === u.id);
        if (idx !== -1) srv.members[idx] = { ...srv.members[idx], ...u };
      }
      for (const listKey of ["friends", "incoming", "outgoing"]) {
        const idx = state.friendsData[listKey].findIndex((f) => f.id === u.id);
        if (idx !== -1) state.friendsData[listKey][idx] = { ...state.friendsData[listKey][idx], ...u };
      }
      renderSidebar();
      renderMembersSidebar();
      if (state.viewMode === "home" && !state.activeDmUserId) renderMainBody();
      break;
    }

    case "friends_updated": {
      state.friendsData = await api.getFriends();
      renderSidebar();
      if (state.viewMode === "home" && !state.activeDmUserId) renderMainBody();
      break;
    }

    case "server_updated": {
      state.servers = await api.getServers();
      renderServerRail();
      renderSidebar();
      renderMembersSidebar();
      break;
    }

    case "channel_message": {
      const msg = data.message;
      if (state.viewMode === "server" && state.activeChannelId === msg.channel_id) {
        if (!state.messages.some((m) => m.id === msg.id)) {
          state.messages.push(msg);
          renderChatMessages(true);
        }
      }
      break;
    }

    case "dm_message": {
      const msg = data.message;
      const peerId = msg.sender_id === state.user.id ? msg.receiver_id : msg.sender_id;
      if (state.viewMode === "home" && state.activeDmUserId === peerId) {
        if (!state.messages.some((m) => m.id === msg.id)) {
          state.messages.push(msg);
          renderChatMessages(true);
        }
      } else if (msg.sender_id !== state.user.id) {
        showToast(`Nova mensagem de ${msg.display_name}`);
      }
      break;
    }

    case "typing": {
      const matchesChannel =
        state.viewMode === "server" && data.channel_id && data.channel_id === state.activeChannelId;
      const matchesDm =
        state.viewMode === "home" && data.dm_user_id === state.user.id && state.activeDmUserId === data.user_id;
      if (matchesChannel || matchesDm) {
        const existing = state.typingUsers.get(data.user_id);
        if (existing) clearTimeout(existing.timeout);
        const timeout = setTimeout(() => {
          state.typingUsers.delete(data.user_id);
          renderTypingIndicator();
        }, 2500);
        state.typingUsers.set(data.user_id, { name: data.display_name, timeout });
        renderTypingIndicator();
      }
      break;
    }

    case "voice_channel_update": {
      const srv = state.servers.find((s) => s.id === data.server_id);
      if (srv) {
        srv.voice_states = srv.voice_states || {};
        srv.voice_states[data.channel_id] = data.participants;
      }
      if (state.voiceChannelId === data.channel_id) {
        rtc.syncParticipants(data.participants);
        renderVoiceStage();
      }
      renderSidebar();
      break;
    }

    case "rtc_signal": {
      await rtc.handleSignal(data);
      break;
    }
  }
}

// ---------- Auth Flow ----------

function toggleAuthMode() {
  state.isRegisterMode = !state.isRegisterMode;
  const reg = state.isRegisterMode;
  $("auth-title").textContent = reg ? "Criar uma conta" : "Boas-vindas de volta!";
  $("auth-subtitle").textContent = reg
    ? "Entre no Sherex para conversar com seus amigos."
    : "Estamos muito animados em te ver novamente!";
  $("auth-login-label").textContent = reg ? "NOME DE USUÁRIO" : "E-MAIL OU NOME DE USUÁRIO";
  $("auth-email-group").classList.toggle("hidden", !reg);
  $("auth-display-group").classList.toggle("hidden", !reg);
  $("auth-email-input").required = reg;
  $("auth-submit-btn").textContent = reg ? "Continuar" : "Entrar";
  $("auth-switch-text").textContent = reg ? "Já tem uma conta?" : "Precisando de uma conta?";
  $("auth-switch-btn").textContent = reg ? "Entrar" : "Registre-se";
  $("auth-error").classList.add("hidden");
}

$("auth-switch-btn").addEventListener("click", toggleAuthMode);

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("auth-error").classList.add("hidden");
  const login = $("auth-login-input").value.trim();
  const password = $("auth-password-input").value;

  try {
    let res;
    if (state.isRegisterMode) {
      const email = $("auth-email-input").value.trim();
      const display_name = $("auth-display-input").value.trim() || login;
      res = await api.register({ username: login, email, display_name, password });
    } else {
      res = await api.login({ login, password });
    }
    setToken(res.token);
    state.user = res.user;
    await enterApp();
  } catch (err) {
    $("auth-error").textContent = err.message;
    $("auth-error").classList.remove("hidden");
  }
});

async function bootstrap() {
  const token = getToken();
  if (!token) {
    $("auth-screen").classList.remove("hidden");
    $("app-shell").classList.add("hidden");
    return;
  }
  try {
    state.user = await api.me();
    await enterApp();
  } catch {
    setToken("");
    $("auth-screen").classList.remove("hidden");
    $("app-shell").classList.add("hidden");
  }
}

async function enterApp() {
  $("auth-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");

  const [servers, friendsData] = await Promise.all([api.getServers(), api.getFriends()]);
  state.servers = servers;
  state.friendsData = friendsData;

  connectWebSocket();
  renderAll();
}

// ---------- Rendering ----------

function renderAll() {
  renderServerRail();
  renderSidebar();
  renderUserPanel();
  renderMainHeader();
  renderVoiceStage();
  renderMainBody();
  renderMembersSidebar();
}

function renderServerRail() {
  $("home-rail-btn").classList.toggle("active", state.viewMode === "home");
  const list = $("server-list");
  list.innerHTML = "";

  for (const srv of state.servers) {
    const item = document.createElement("div");
    item.className = `rail-item ${state.viewMode === "server" && state.activeServerId === srv.id ? "active" : ""}`;
    item.title = srv.name;
    item.innerHTML = `
      <div class="rail-pill"></div>
      <button type="button" class="server-icon" style="background:${escapeHtml(srv.icon_color)}">
        ${escapeHtml(initials(srv.name))}
      </button>
    `;
    item.addEventListener("click", () => selectServer(srv.id));
    list.appendChild(item);
  }
}

$("home-rail-btn").addEventListener("click", () => {
  state.viewMode = "home";
  state.activeDmUserId = null;
  renderAll();
});

async function selectServer(serverId) {
  state.viewMode = "server";
  state.activeServerId = serverId;
  const srv = state.servers.find((s) => s.id === serverId);
  const firstText = srv?.channels.find((c) => c.type === "text");
  state.activeChannelId = firstText ? firstText.id : null;
  state.messages = state.activeChannelId ? await api.getChannelMessages(state.activeChannelId) : [];
  renderAll();
}

function renderSidebar() {
  const container = $("sidebar-content");
  const actionBtn = $("sidebar-action-btn");

  if (state.viewMode === "home") {
    $("sidebar-title").textContent = "Mensagens Diretas";
    actionBtn.classList.add("hidden");

    const pendingCount = state.friendsData.incoming.length;
    let html = `
      <div class="channel-item ${!state.activeDmUserId ? "active" : ""}" id="nav-friends-btn">
        <span class="channel-hash">👋</span>
        <span>Amigos</span>
        ${pendingCount ? `<span class="live-badge">${pendingCount}</span>` : ""}
      </div>
      <div class="channel-category"><span>MENSAGENS DIRETAS</span></div>
    `;

    for (const f of state.friendsData.friends) {
      const active = state.activeDmUserId === f.id ? "active" : "";
      html += `
        <div class="dm-item ${active}" data-dm-id="${f.id}">
          <div class="avatar-wrap" style="width:28px;height:28px">
            <div class="avatar" style="background:${escapeHtml(f.avatar_color)};font-size:11px">${escapeHtml(initials(f.display_name))}</div>
            <span class="status-dot ${f.effective_status}"></span>
          </div>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.display_name)}</span>
        </div>
      `;
    }
    container.innerHTML = html;

    $("nav-friends-btn")?.addEventListener("click", () => {
      state.activeDmUserId = null;
      renderAll();
    });
    container.querySelectorAll("[data-dm-id]").forEach((el) => {
      el.addEventListener("click", () => openDm(el.dataset.dmId));
    });
    return;
  }

  // Server Sidebar
  const srv = state.servers.find((s) => s.id === state.activeServerId);
  if (!srv) return;
  $("sidebar-title").textContent = srv.name;
  actionBtn.classList.remove("hidden");
  actionBtn.title = `Copiar código de convite: ${srv.invite_code}`;
  actionBtn.textContent = "🔗";
  actionBtn.onclick = () => {
    navigator.clipboard?.writeText(srv.invite_code);
    showToast(`Código de convite copiado: ${srv.invite_code}`, "success");
  };

  const textChannels = srv.channels.filter((c) => c.type === "text");
  const voiceChannels = srv.channels.filter((c) => c.type === "voice");

  let html = `
    <div class="channel-category">
      <span>CANAIS DE TEXTO</span>
      <button type="button" data-create-ch="text" title="Criar canal de texto">+</button>
    </div>
  `;
  for (const ch of textChannels) {
    const active = state.activeChannelId === ch.id ? "active" : "";
    html += `
      <div class="channel-item ${active}" data-text-ch="${ch.id}">
        <span class="channel-hash">#</span>
        <span>${escapeHtml(ch.name)}</span>
      </div>
    `;
  }

  html += `
    <div class="channel-category">
      <span>CANAIS DE VOZ</span>
      <button type="button" data-create-ch="voice" title="Criar canal de voz">+</button>
    </div>
  `;
  for (const ch of voiceChannels) {
    const active = state.voiceChannelId === ch.id ? "active" : "";
    const participants = (srv.voice_states && srv.voice_states[ch.id]) || [];
    html += `
      <div class="channel-item ${active}" data-voice-ch="${ch.id}">
        <span class="channel-hash">🔊</span>
        <span>${escapeHtml(ch.name)}</span>
      </div>
      <div class="voice-participants-list">
        ${participants
          .map(
            (p) => `
          <div class="voice-mini-user">
            <div class="voice-mini-avatar ${p.speaking ? "speaking" : ""}" style="background:${escapeHtml(p.avatar_color)}">
              ${escapeHtml(initials(p.display_name))}
            </div>
            <span>${escapeHtml(p.display_name)}</span>
            ${p.muted ? '<span title="Mutado">🔇</span>' : ""}
            ${p.screen_sharing ? '<span class="live-badge">AO VIVO</span>' : ""}
          </div>
        `
          )
          .join("")}
      </div>
    `;
  }

  container.innerHTML = html;

  container.querySelectorAll("[data-text-ch]").forEach((el) => {
    el.addEventListener("click", () => selectTextChannel(el.dataset.textCh));
  });
  container.querySelectorAll("[data-voice-ch]").forEach((el) => {
    el.addEventListener("click", () => joinVoiceChannel(el.dataset.voiceCh));
  });
  container.querySelectorAll("[data-create-ch]").forEach((el) => {
    el.addEventListener("click", () => openCreateChannelModal(el.dataset.createCh));
  });
}

async function selectTextChannel(channelId) {
  state.activeChannelId = channelId;
  state.messages = await api.getChannelMessages(channelId);
  renderSidebar();
  renderMainHeader();
  renderMainBody();
}

async function openDm(friendId) {
  state.viewMode = "home";
  state.activeDmUserId = friendId;
  state.messages = await api.getDmMessages(friendId);
  renderAll();
}

function renderUserPanel() {
  if (!state.user) return;
  $("my-avatar").textContent = initials(state.user.display_name);
  $("my-avatar").style.background = state.user.avatar_color;
  $("my-status-dot").className = `status-dot ${state.user.effective_status || state.user.status}`;
  $("my-display-name").textContent = state.user.display_name;
  $("my-username").textContent = state.user.custom_status || `@${state.user.username}`;

  $("mic-btn").classList.toggle("active-danger", state.muted || state.deafened);
  $("deafen-btn").classList.toggle("active-danger", state.deafened);

  const voiceBar = $("voice-status-bar");
  if (state.voiceChannelId) {
    voiceBar.classList.remove("hidden");
    const ch = findChannelById(state.voiceChannelId);
    $("voice-channel-label").textContent = ch ? ch.name : "Canal de Voz";
    $("voice-screen-btn").classList.toggle("active-green", Boolean(rtc.localScreenStream));
  } else {
    voiceBar.classList.add("hidden");
  }
}

function findChannelById(channelId) {
  for (const srv of state.servers) {
    const ch = srv.channels.find((c) => c.id === channelId);
    if (ch) return ch;
  }
  return null;
}

function renderMainHeader() {
  const header = $("main-header");
  if (state.viewMode === "home") {
    if (state.activeDmUserId) {
      const friend = state.friendsData.friends.find((f) => f.id === state.activeDmUserId);
      header.innerHTML = `
        <div class="header-left">
          <span style="color:var(--text-muted)">@</span>
          <span>${escapeHtml(friend ? friend.display_name : "DM")}</span>
        </div>
        <div>
          <button type="button" class="btn-ghost btn-sm" id="dm-quick-voice-btn">🔊 Entrar em call</button>
        </div>
      `;
      $("dm-quick-voice-btn")?.addEventListener("click", () => {
        const firstVoice = state.servers[0]?.channels.find((c) => c.type === "voice");
        if (firstVoice) joinVoiceChannel(firstVoice.id);
        else showToast("Crie um canal de voz em um servidor para iniciar uma call.", "info");
      });
      return;
    }

    const pendingCount = state.friendsData.incoming.length;
    header.innerHTML = `
      <div class="header-left">
        <span>👋 Amigos</span>
        <div class="header-tabs">
          <button type="button" class="tab-btn ${state.homeTab === "online" ? "active" : ""}" data-htab="online">Online</button>
          <button type="button" class="tab-btn ${state.homeTab === "all" ? "active" : ""}" data-htab="all">Todos</button>
          <button type="button" class="tab-btn ${state.homeTab === "pending" ? "active" : ""}" data-htab="pending">
            Pendentes ${pendingCount ? `(${pendingCount})` : ""}
          </button>
          <button type="button" class="tab-btn add-friend ${state.homeTab === "add" ? "active" : ""}" data-htab="add">Adicionar Amigo</button>
        </div>
      </div>
    `;
    header.querySelectorAll("[data-htab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.homeTab = btn.dataset.htab;
        renderMainHeader();
        renderMainBody();
      });
    });
    return;
  }

  const srv = state.servers.find((s) => s.id === state.activeServerId);
  const ch = srv?.channels.find((c) => c.id === state.activeChannelId);
  header.innerHTML = `
    <div class="header-left">
      <span style="color:var(--channel-icon);font-size:20px">#</span>
      <span>${escapeHtml(ch ? ch.name : "canal")}</span>
    </div>
    <div style="display:flex;align-items:center;gap:8px">
      <span style="font-size:12px;color:var(--text-muted)">Convite: <strong>${escapeHtml(srv?.invite_code || "")}</strong></span>
      <button type="button" class="icon-btn" id="toggle-members-btn" title="Lista de Membros">👥</button>
    </div>
  `;
  $("toggle-members-btn")?.addEventListener("click", () => {
    state.showMembers = !state.showMembers;
    renderMembersSidebar();
  });
}

function renderMembersSidebar() {
  const sidebar = $("members-sidebar");
  if (state.viewMode !== "server" || !state.showMembers) {
    sidebar.classList.add("hidden");
    return;
  }
  const srv = state.servers.find((s) => s.id === state.activeServerId);
  if (!srv) {
    sidebar.classList.add("hidden");
    return;
  }
  sidebar.classList.remove("hidden");

  const online = srv.members.filter((m) => m.is_online);
  const offline = srv.members.filter((m) => !m.is_online);

  const renderRow = (m, isOff) => `
    <div class="member-row ${isOff ? "offline" : ""}" data-member-id="${m.id}">
      <div class="avatar-wrap">
        <div class="avatar" style="background:${escapeHtml(m.avatar_color)}">${escapeHtml(initials(m.display_name))}</div>
        <span class="status-dot ${m.effective_status}"></span>
      </div>
      <div style="min-width:0">
        <div style="font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(m.display_name)}</div>
        ${m.custom_status ? `<div style="font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(m.custom_status)}</div>` : ""}
      </div>
    </div>
  `;

  sidebar.innerHTML = `
    <div class="member-group-title">ONLINE — ${online.length}</div>
    ${online.map((m) => renderRow(m, false)).join("")}
    <div class="member-group-title">OFFLINE — ${offline.length}</div>
    ${offline.map((m) => renderRow(m, true)).join("")}
  `;
}

function renderMainBody() {
  const body = $("main-body");
  if (state.viewMode === "home" && !state.activeDmUserId) {
    renderFriendsView(body);
    return;
  }
  renderChatView(body);
}

function renderFriendsView(container) {
  if (state.homeTab === "add") {
    container.innerHTML = `
      <div class="friends-container">
        <div class="add-friend-box">
          <h2>ADICIONAR AMIGO</h2>
          <p>Você pode adicionar amigos usando o nome de usuário do Sherex.</p>
          <form id="add-friend-form" class="add-friend-input-row">
            <input type="text" id="add-friend-username" placeholder="Digite o nome de usuário (ex: joao123)" required />
            <button type="submit" class="btn-blurple">Enviar pedido de amizade</button>
          </form>
        </div>
      </div>
    `;
    $("add-friend-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const uname = $("add-friend-username").value.trim();
      try {
        const res = await api.addFriend(uname);
        showToast(
          res.status === "accepted"
            ? `Agora vocês são amigos: ${res.target.display_name}!`
            : `Pedido enviado para ${res.target.display_name}!`,
          "success"
        );
        $("add-friend-username").value = "";
        state.friendsData = await api.getFriends();
        renderSidebar();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    return;
  }

  let list = [];
  let title = "";
  if (state.homeTab === "online") {
    list = state.friendsData.friends.filter((f) => f.is_online);
    title = `ONLINE — ${list.length}`;
  } else if (state.homeTab === "all") {
    list = state.friendsData.friends;
    title = `TODOS OS AMIGOS — ${list.length}`;
  } else if (state.homeTab === "pending") {
    const inc = state.friendsData.incoming.map((u) => ({ ...u, _dir: "in" }));
    const out = state.friendsData.outgoing.map((u) => ({ ...u, _dir: "out" }));
    list = [...inc, ...out];
    title = `PENDENTES — ${list.length}`;
  }

  container.innerHTML = `
    <div class="friends-container">
      <div class="friends-section-title">${title}</div>
      ${
        list.length === 0
          ? `<p style="color:var(--text-muted);margin-top:20px">Ninguém por aqui ainda.</p>`
          : list
              .map(
                (u) => `
          <div class="friend-row">
            <div class="friend-info">
              <div class="avatar-wrap">
                <div class="avatar" style="background:${escapeHtml(u.avatar_color)}">${escapeHtml(initials(u.display_name))}</div>
                <span class="status-dot ${u.effective_status}"></span>
              </div>
              <div>
                <div style="font-weight:600">${escapeHtml(u.display_name)} <span style="color:var(--text-muted);font-weight:400;font-size:12px">@${escapeHtml(u.username)}</span></div>
                <div style="font-size:12px;color:var(--text-muted)">${
                  u._dir === "in"
                    ? "Pedido de amizade recebido"
                    : u._dir === "out"
                    ? "Pedido de amizade enviado"
                    : u.is_online
                    ? "Online"
                    : "Offline"
                }</div>
              </div>
            </div>
            <div class="friend-actions">
              ${
                state.homeTab === "pending"
                  ? u._dir === "in"
                    ? `<button type="button" class="btn-green btn-sm" data-accept-friend="${u.id}">Aceitar</button>
                       <button type="button" class="btn-ghost btn-sm" data-remove-friend="${u.id}">Recusar</button>`
                    : `<button type="button" class="btn-ghost btn-sm" data-remove-friend="${u.id}">Cancelar</button>`
                  : `<button type="button" class="icon-btn" data-open-dm="${u.id}" title="Mensagem">💬</button>
                     <button type="button" class="icon-btn danger" data-remove-friend="${u.id}" title="Remover amigo">✕</button>`
              }
            </div>
          </div>
        `
              )
              .join("")
      }
    </div>
  `;

  container.querySelectorAll("[data-open-dm]").forEach((btn) => {
    btn.addEventListener("click", () => openDm(btn.dataset.openDm));
  });
  container.querySelectorAll("[data-accept-friend]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.acceptFriend(btn.dataset.acceptFriend);
      state.friendsData = await api.getFriends();
      renderSidebar();
      renderMainHeader();
      renderMainBody();
    });
  });
  container.querySelectorAll("[data-remove-friend]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.removeFriend(btn.dataset.removeFriend);
      state.friendsData = await api.getFriends();
      renderSidebar();
      renderMainHeader();
      renderMainBody();
    });
  });
}

function renderChatView(container) {
  const isDm = state.viewMode === "home";
  const placeholder = isDm ? "Conversar na DM..." : "Conversar no canal...";

  container.innerHTML = `
    <div class="chat-messages" id="chat-messages"></div>
    <div class="typing-indicator" id="typing-indicator"></div>
    <div class="chat-input-wrap">
      <form class="chat-input-box" id="chat-form">
        <label class="icon-btn" title="Enviar imagem ou arquivo" style="cursor:pointer">
          ➕
          <input type="file" id="chat-file-input" class="hidden" />
        </label>
        <input type="text" id="chat-input" placeholder="${placeholder}" autocomplete="off" />
        <button type="submit" class="btn-blurple btn-sm">Enviar</button>
      </form>
    </div>
  `;

  renderChatMessages(true);

  const input = $("chat-input");
  let lastTypingSent = 0;
  input.addEventListener("input", () => {
    const now = Date.now();
    if (now - lastTypingSent > 1800) {
      lastTypingSent = now;
      wsSend({
        type: "typing",
        channel_id: isDm ? null : state.activeChannelId,
        dm_user_id: isDm ? state.activeDmUserId : null,
      });
    }
  });

  $("chat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = input.value.trim();
    if (!content) return;
    input.value = "";
    try {
      if (isDm) {
        await api.sendDmMessage(state.activeDmUserId, { content });
      } else {
        await api.sendChannelMessage(state.activeChannelId, { content });
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("chat-file-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const uploaded = await api.uploadFile(file);
      const body = { content: input.value.trim(), attachment_url: uploaded.url, attachment_name: uploaded.name };
      input.value = "";
      if (isDm) await api.sendDmMessage(state.activeDmUserId, body);
      else await api.sendChannelMessage(state.activeChannelId, body);
    } catch (err) {
      showToast("Erro ao enviar arquivo: " + err.message, "error");
    }
  });
}

function renderChatMessages(scrollBottom = false) {
  const box = $("chat-messages");
  if (!box) return;

  let html = `
    <div class="chat-welcome">
      <h2>Bem-vindo ao início da conversa!</h2>
      <p>Envie mensagens, imagens ou entre em uma chamada de voz com seus amigos.</p>
    </div>
  `;

  let prevAuthor = null;
  let prevTime = 0;

  for (const m of state.messages) {
    const authorId = m.author_id || m.sender_id;
    const msgTime = new Date(m.created_at).getTime();
    const compact = prevAuthor === authorId && msgTime - prevTime < 5 * 60 * 1000;
    prevAuthor = authorId;
    prevTime = msgTime;

    const safeAttachment =
      m.attachment_url && m.attachment_url.startsWith("/uploads/") ? m.attachment_url : "";
    const isImg = safeAttachment && /\.(png|jpe?g|gif|webp)$/i.test(safeAttachment);
    const attachmentHtml = safeAttachment
      ? `<div class="msg-attachment">${
          isImg
            ? `<img src="${escapeHtml(safeAttachment)}" alt="${escapeHtml(m.attachment_name)}" />`
            : `<a class="file-chip" href="${escapeHtml(safeAttachment)}" target="_blank" rel="noopener noreferrer">📎 ${escapeHtml(m.attachment_name || "Arquivo")}</a>`
        }</div>`
      : "";

    if (compact) {
      html += `
        <div class="msg-group compact">
          <div class="msg-content-wrap">
            ${m.content ? `<div class="msg-text">${escapeHtml(m.content)}</div>` : ""}
            ${attachmentHtml}
          </div>
        </div>
      `;
    } else {
      html += `
        <div class="msg-group">
          <div class="msg-avatar" style="background:${escapeHtml(m.avatar_color)}">${escapeHtml(initials(m.display_name))}</div>
          <div class="msg-content-wrap">
            <div class="msg-header">
              <span class="msg-author">${escapeHtml(m.display_name)}</span>
              <span class="msg-time">${formatTime(m.created_at)}</span>
            </div>
            ${m.content ? `<div class="msg-text">${escapeHtml(m.content)}</div>` : ""}
            ${attachmentHtml}
          </div>
        </div>
      `;
    }
  }

  box.innerHTML = html;
  if (scrollBottom) {
    box.scrollTop = box.scrollHeight;
  }
}

function renderTypingIndicator() {
  const el = $("typing-indicator");
  if (!el) return;
  const names = Array.from(state.typingUsers.values()).map((v) => v.name);
  if (names.length === 0) {
    el.textContent = "";
  } else if (names.length === 1) {
    el.textContent = `${names[0]} está digitando...`;
  } else {
    el.textContent = `${names.join(", ")} estão digitando...`;
  }
}

// ---------- Voice & Screen Share ----------

async function joinVoiceChannel(channelId) {
  if (state.voiceChannelId === channelId) {
    state.voiceStageMinimized = false;
    renderVoiceStage();
    return;
  }
  state.voiceChannelId = channelId;
  state.voiceStageMinimized = false;
  await rtc.joinChannel(channelId, state.user.id, {
    muted: state.muted,
    deafened: state.deafened,
  });
  wsSend({
    type: "voice_join",
    channel_id: channelId,
    muted: state.muted,
    deafened: state.deafened,
  });
  renderUserPanel();
  renderVoiceStage();
}

function leaveVoiceChannel() {
  if (!state.voiceChannelId) return;
  rtc.leaveChannel();
  wsSend({ type: "voice_leave" });
  state.voiceChannelId = null;
  renderUserPanel();
  renderVoiceStage();
  renderSidebar();
}

function renderVoiceStage() {
  const stage = $("voice-stage");
  if (!state.voiceChannelId || state.voiceStageMinimized) {
    stage.classList.add("hidden");
    return;
  }
  stage.classList.remove("hidden");

  const ch = findChannelById(state.voiceChannelId);
  $("voice-stage-title").textContent = `🔊 ${ch ? ch.name : "Chamada de Voz"}`;

  let participants = [];
  for (const srv of state.servers) {
    if (srv.voice_states && srv.voice_states[state.voiceChannelId]) {
      participants = srv.voice_states[state.voiceChannelId];
      break;
    }
  }

  const grid = $("voice-grid");
  grid.innerHTML = "";

  // Screen shares first
  for (const scr of rtc.getScreenStreams()) {
    const owner = participants.find((p) => p.user_id === scr.userId);
    const tile = document.createElement("div");
    tile.className = "voice-tile screen-tile";
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    video.muted = scr.isLocal;
    video.srcObject = scr.stream;
    tile.appendChild(video);

    const label = document.createElement("div");
    label.className = "voice-tile-name";
    label.textContent = `🖥️ Tela de ${owner ? owner.display_name : "Usuário"}`;
    tile.appendChild(label);
    grid.appendChild(tile);
  }

  // Participant tiles
  for (const p of participants) {
    const tile = document.createElement("div");
    tile.className = `voice-tile ${p.speaking ? "speaking" : ""}`;
    tile.innerHTML = `
      <div class="voice-tile-avatar" style="background:${escapeHtml(p.avatar_color)}">${escapeHtml(initials(p.display_name))}</div>
      <div class="voice-tile-name">${escapeHtml(p.display_name)} ${p.muted ? "🔇" : ""}</div>
    `;
    grid.appendChild(tile);
  }
}

$("toggle-voice-stage-btn").addEventListener("click", () => {
  state.voiceStageMinimized = true;
  renderVoiceStage();
});

$("voice-disconnect-btn").addEventListener("click", leaveVoiceChannel);

$("voice-screen-btn").addEventListener("click", async () => {
  if (!state.voiceChannelId) return;
  try {
    if (rtc.localScreenStream) {
      await rtc.stopScreenShare(true);
      wsSend({ type: "voice_state", screen_sharing: false });
    } else {
      await rtc.startScreenShare();
      wsSend({ type: "voice_state", screen_sharing: true });
    }
    renderUserPanel();
    renderVoiceStage();
  } catch (err) {
    showToast("Transmissão de tela cancelada ou não suportada.", "info");
  }
});

$("mic-btn").addEventListener("click", () => {
  state.muted = !state.muted;
  rtc.setMuted(state.muted);
  wsSend({ type: "voice_state", muted: state.muted });
  renderUserPanel();
});

$("deafen-btn").addEventListener("click", () => {
  state.deafened = !state.deafened;
  rtc.setDeafened(state.deafened);
  wsSend({ type: "voice_state", deafened: state.deafened, muted: state.muted || state.deafened });
  renderUserPanel();
});

// ---------- Modals (Servers, Channels, Settings, Status) ----------

$("add-server-btn").addEventListener("click", () => {
  openModal(`
    <h2 class="modal-title">Crie ou entre em um servidor</h2>
    <p class="modal-sub">Seu servidor é onde você e seus amigos se reúnem.</p>
    <form id="create-srv-form">
      <div class="form-group">
        <label>NOME DO SERVIDOR</label>
        <input type="text" id="new-srv-name" placeholder="Servidor da Galera" required />
      </div>
      <button type="submit" class="btn-blurple btn-full">Criar Servidor</button>
    </form>
    <div style="margin:18px 0;border-top:1px solid var(--divider)"></div>
    <form id="join-srv-form">
      <div class="form-group">
        <label>OU ENTRE COM UM CÓDIGO DE CONVITE</label>
        <input type="text" id="join-srv-code" placeholder="Ex: SHEREX" required />
      </div>
      <button type="submit" class="btn-green btn-full">Entrar no Servidor</button>
    </form>
  `);

  $("create-srv-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("new-srv-name").value.trim();
    const srv = await api.createServer(name, "#5865F2");
    state.servers.push(srv);
    closeModal();
    await selectServer(srv.id);
  });

  $("join-srv-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const srv = await api.joinServer($("join-srv-code").value.trim());
      state.servers = await api.getServers();
      closeModal();
      await selectServer(srv.id);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
});

function openCreateChannelModal(type) {
  openModal(`
    <h2 class="modal-title">Criar Canal ${type === "voice" ? "de Voz" : "de Texto"}</h2>
    <form id="create-ch-form">
      <div class="form-group">
        <label>NOME DO CANAL</label>
        <input type="text" id="new-ch-name" placeholder="${type === "voice" ? "Sala VIP" : "off-topic"}" required />
      </div>
      <div class="modal-actions">
        <button type="button" class="btn-ghost" id="cancel-ch-btn">Cancelar</button>
        <button type="submit" class="btn-blurple">Criar Canal</button>
      </div>
    </form>
  `);
  $("cancel-ch-btn").addEventListener("click", closeModal);
  $("create-ch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await api.createChannel(state.activeServerId, $("new-ch-name").value.trim(), type);
    state.servers = await api.getServers();
    closeModal();
    renderSidebar();
  });
}

$("settings-btn").addEventListener("click", () => {
  openModal(`
    <h2 class="modal-title">Minha Conta</h2>
    <form id="settings-form">
      <div class="form-group">
        <label>NOME EXIBIDO</label>
        <input type="text" id="set-display-name" value="${escapeHtml(state.user.display_name)}" required />
      </div>
      <div class="form-group">
        <label>STATUS PERSONALIZADO</label>
        <input type="text" id="set-custom-status" value="${escapeHtml(state.user.custom_status || "")}" placeholder="Jogando algo..." />
      </div>
      <div class="form-group">
        <label>STATUS</label>
        <select id="set-status">
          <option value="online" ${state.user.status === "online" ? "selected" : ""}>Online</option>
          <option value="idle" ${state.user.status === "idle" ? "selected" : ""}>Ausente</option>
          <option value="dnd" ${state.user.status === "dnd" ? "selected" : ""}>Não Perturbe</option>
          <option value="invisible" ${state.user.status === "invisible" ? "selected" : ""}>Invisível</option>
        </select>
      </div>
      <div class="modal-actions" style="justify-content:space-between">
        <button type="button" class="btn-danger" id="logout-btn">Sair da Conta</button>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn-ghost" id="cancel-set-btn">Cancelar</button>
          <button type="submit" class="btn-blurple">Salvar</button>
        </div>
      </div>
    </form>
  `);

  $("cancel-set-btn").addEventListener("click", closeModal);
  $("logout-btn").addEventListener("click", () => {
    leaveVoiceChannel();
    setToken("");
    state.user = null;
    if (state.ws) state.ws.close();
    closeModal();
    bootstrap();
  });
  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    state.user = await api.updateMe({
      display_name: $("set-display-name").value.trim(),
      custom_status: $("set-custom-status").value.trim(),
      status: $("set-status").value,
    });
    closeModal();
    renderUserPanel();
    showToast("Perfil atualizado!", "success");
  });
});

$("user-status-trigger").addEventListener("click", () => $("settings-btn").click());

bootstrap();

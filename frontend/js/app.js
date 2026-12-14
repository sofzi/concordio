import { api, getToken, setToken } from "./api.js";
import { icons } from "./icons.js";
import { sounds } from "./sounds.js";
import {
  $,
  EMOJIS,
  avatarInner,
  closeMobileDrawers,
  closeModal,
  escapeHtml,
  findChannelById,
  formatDateDivider,
  formatMessageText,
  formatTime,
  initials,
  isMentioningMe,
  isMobileViewport,
  openLeftDrawer,
  openMembersDrawer,
  openModal,
  rtc,
  safeUploadPath,
  saveNavState,
  serverIconInner,
  showToast,
  state,
  ui,
  wsSend,
} from "./state.js";
import {
  bindVoiceControls,
  joinVoiceChannel,
  leaveVoiceChannel,
  openIncomingCallModal,
  renderVoiceStage,
  startDmCall,
} from "./ui_voice.js";
import {
  applyAppearancePrefs,
  bindSettingsControls,
  openServerSettingsModal,
  openSettingsModal,
} from "./ui_settings.js";

applyAppearancePrefs();

$("mobile-backdrop")?.addEventListener("click", closeMobileDrawers);

// Swipe gesture to open/close navigation drawer on mobile
let _touchStartX = 0;
let _touchStartY = 0;
window.addEventListener(
  "touchstart",
  (e) => {
    if (!isMobileViewport() || !e.touches?.[0]) return;
    _touchStartX = e.touches[0].clientX;
    _touchStartY = e.touches[0].clientY;
  },
  { passive: true }
);
window.addEventListener(
  "touchend",
  (e) => {
    if (!isMobileViewport() || !e.changedTouches?.[0]) return;
    const dx = e.changedTouches[0].clientX - _touchStartX;
    const dy = Math.abs(e.changedTouches[0].clientY - _touchStartY);
    if (dy > 60) return;
    if (_touchStartX < 36 && dx > 65) {
      openLeftDrawer();
    } else if (dx < -65) {
      closeMobileDrawers();
    }
  },
  { passive: true }
);

$("modal-overlay").addEventListener("click", (e) => {
  if (e.target === $("modal-overlay")) closeModal();
});

// ---------- Push-to-Talk Keyboard Hooks ----------

window.addEventListener("keydown", (e) => {
  if (!state.pttEnabled || !state.voiceChannelId) return;
  const tag = (e.target && e.target.tagName) || "";
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
  if (e.code === state.pttKey) {
    e.preventDefault();
    if (!rtc.pttActive) {
      rtc.setPttActive(true);
    }
  }
});

window.addEventListener("keyup", (e) => {
  if (!state.pttEnabled || !state.voiceChannelId) return;
  if (e.code === state.pttKey) {
    rtc.setPttActive(false);
  }
});

// ---------- WebSocket ----------

let _wsHeartbeatTimer = null;
let _wsConnectedOnce = false;
let _lastPongAt = 0;

async function syncActiveThreadMessages() {
  if (!state.user) return;
  try {
    if (state.viewMode === "server" && state.activeChannelId) {
      const fresh = await api.getChannelMessages(state.activeChannelId);
      setBoundedCache(state.messageCache, `ch:${state.activeChannelId}`, fresh, 30);
      if (state.activeChannelId) {
        state.messages = fresh;
        renderChatMessages(true);
      }
    } else if (state.viewMode === "home" && state.activeDmUserId) {
      const fresh = await api.getDmMessages(state.activeDmUserId);
      setBoundedCache(state.messageCache, `dm:${state.activeDmUserId}`, fresh, 30);
      if (state.activeDmUserId) {
        state.messages = fresh;
        renderChatMessages(true);
      }
    }
  } catch {
    // Ignore transient sync error
  }
}

function connectWebSocket() {
  const token = getToken();
  if (!token) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  state.ws = ws;

  ws.onopen = () => {
    $("reconnect-banner")?.classList.add("hidden");
    _lastPongAt = Date.now();
    if (_wsConnectedOnce) {
      syncActiveThreadMessages();
    }
    _wsConnectedOnce = true;
    if (state.voiceChannelId) {
      wsSend({
        type: "voice_join",
        channel_id: state.voiceChannelId,
        muted: state.muted,
        deafened: state.deafened,
      });
    }
    if (ws.readyState === WebSocket.OPEN) {
      state._lastPingAt = performance.now();
      ws.send(JSON.stringify({ type: "ping" }));
    }
    if (_wsHeartbeatTimer) clearInterval(_wsHeartbeatTimer);
    _wsHeartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        if (Date.now() - _lastPongAt > 28000) {
          ws.close();
          return;
        }
        state._lastPingAt = performance.now();
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 12000);
  };

  ws.onmessage = async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "pong") {
      _lastPongAt = Date.now();
      if (state._lastPingAt) {
        state.wsPingMs = Math.max(1, Math.round(performance.now() - state._lastPingAt));
        const lbl = document.querySelector(".voice-connected-label");
        if (lbl && state.voiceChannelId) lbl.textContent = `Voz conectada • ${state.wsPingMs} ms`;
      }
      return;
    }
    try {
      await handleWsEvent(data);
    } catch (err) {
      console.error("WS event error:", err, data?.type);
    }
  };

  ws.onclose = () => {
    if (_wsHeartbeatTimer) {
      clearInterval(_wsHeartbeatTimer);
      _wsHeartbeatTimer = null;
    }
    if (state.ws === ws) state.ws = null;
    if (getToken() && state.user) {
      $("reconnect-banner")?.classList.remove("hidden");
      setTimeout(connectWebSocket, 1500);
    }
  };
}

let _lastFocusSyncAt = 0;
function checkWsAndSync() {
  if (!getToken() || !state.user) return;
  const now = Date.now();
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    connectWebSocket();
    return;
  }
  if (now - _lastFocusSyncAt < 3000) return;
  _lastFocusSyncAt = now;
  state._lastPingAt = performance.now();
  state.ws.send(JSON.stringify({ type: "ping" }));
  syncActiveThreadMessages();
  setTimeout(() => {
    if (_lastPongAt < now && state.ws) {
      state.ws.close();
    }
  }, 2500);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkWsAndSync();
});
window.addEventListener("focus", checkWsAndSync);

window.addEventListener("online", () => {
  if (getToken() && state.user) connectWebSocket();
});

function setBoundedCache(map, key, val, maxEntries = 30) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
}

function upsertIncomingMessage(msg) {
  if (state.messages.some((m) => m.id === msg.id)) return;
  const senderId = msg.author_id || msg.sender_id;
  if (state.typingUsers.has(senderId)) {
    const t = state.typingUsers.get(senderId);
    clearTimeout(t.timeout);
    state.typingUsers.delete(senderId);
    renderTypingIndicator();
  }
  const tempIdx = state.messages.findIndex(
    (m) =>
      String(m.id).startsWith("temp-") &&
      (m.author_id || m.sender_id) === senderId &&
      m.content === msg.content
  );
  if (tempIdx !== -1) {
    const oldTempId = state.messages[tempIdx].id;
    state.messages[tempIdx] = msg;
    const el = document.querySelector(`[data-msg-id="${oldTempId}"]`);
    if (el) {
      el.dataset.msgId = msg.id;
      el.querySelectorAll("[data-reply-msg],[data-quick-react],[data-pin-msg],[data-edit-msg],[data-del-msg]").forEach((b) => {
        for (const attr of ["replyMsg", "quickReact", "pinMsg", "editMsg", "delMsg"]) {
          if (b.dataset[attr] === oldTempId) b.dataset[attr] = msg.id;
        }
      });
    } else {
      renderChatMessages(false);
    }
  } else {
    state.messages.push(msg);
    const box = $("chat-messages");
    if (box && box.querySelector(".msg-group")) {
      const wasNear = box.scrollHeight - box.scrollTop - box.clientHeight < 280;
      const isDm = state.viewMode === "home";
      const srv = !isDm ? state.servers.find((s) => s.id === state.activeServerId) : null;
      const isSrvOwner = srv && srv.owner_id === state.user.id;
      const prev = state.messages[state.messages.length - 2];
      const prevAuthor = prev ? (prev.author_id || prev.sender_id) : null;
      const compact = Boolean(prev && !msg.reply_to && prevAuthor === senderId && (new Date(msg.created_at) - new Date(prev.created_at)) < 5 * 60 * 1000);
      box.insertAdjacentHTML("beforeend", buildMessageHtml(msg, { isDm, isSrvOwner, compact }));
      bindMessageContainerEvents(box, isDm);
      if (wasNear) {
        box.scrollTop = box.scrollHeight;
        $("jump-present-btn")?.classList.add("hidden");
      } else {
        $("jump-present-btn")?.classList.remove("hidden");
      }
    } else {
      renderChatMessages(true);
    }
  }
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
      if (state.viewMode === "home") renderSidebar();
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
      if (
        state.viewMode === "server" &&
        !state.servers.some((s) => s.id === state.activeServerId)
      ) {
        state.viewMode = "home";
        state.activeServerId = null;
        state.activeChannelId = null;
        saveNavState();
      }
      hideBootLoader();
  renderAll();
      break;
    }

    case "channel_message": {
      const msg = data.message;
      const cacheKey = `ch:${msg.channel_id}`;
      if (state.viewMode === "server" && state.activeChannelId === msg.channel_id) {
        upsertIncomingMessage(msg);
        setBoundedCache(state.messageCache, cacheKey, state.messages, 30);
      } else {
        if (state.messageCache.has(cacheKey)) {
          const cached = state.messageCache.get(cacheKey);
          if (!cached.some((m) => m.id === msg.id)) cached.push(msg);
          setBoundedCache(state.messageCache, cacheKey, cached, 30);
        }
        if (msg.author_id !== state.user.id) {
          state.unreadChannels[msg.channel_id] = (state.unreadChannels[msg.channel_id] || 0) + 1;
          if (state.soundsEnabled) sounds.message();
          if (isMentioningMe(msg.content)) {
            showToast(`${msg.display_name} mencionou você!`, "info");
          }
          renderSidebar();
        }
      }
      break;
    }

    case "channel_message_pinned": {
      if (state.viewMode === "server" && state.activeChannelId === data.channel_id) {
        const m = state.messages.find((x) => x.id === data.message_id);
        if (m) {
          m.is_pinned = data.is_pinned;
          renderChatMessages(false);
        }
      }
      break;
    }

    case "channel_message_updated": {
      if (state.viewMode === "server" && state.activeChannelId === data.channel_id) {
        const m = state.messages.find((x) => x.id === data.message_id);
        if (m) {
          m.content = data.content;
          m.edited_at = data.edited_at;
          renderChatMessages(false);
        }
      }
      break;
    }

    case "channel_message_deleted": {
      if (state.viewMode === "server" && state.activeChannelId === data.channel_id) {
        state.messages = state.messages.filter((x) => x.id !== data.message_id);
        renderChatMessages(false);
      }
      break;
    }

    case "dm_message": {
      const msg = data.message;
      const peerId = msg.sender_id === state.user.id ? msg.receiver_id : msg.sender_id;
      const cacheKey = `dm:${peerId}`;
      if (state.viewMode === "home" && state.activeDmUserId === peerId) {
        upsertIncomingMessage(msg);
        setBoundedCache(state.messageCache, cacheKey, state.messages, 30);
      } else {
        if (state.messageCache.has(cacheKey)) {
          const cached = state.messageCache.get(cacheKey);
          if (!cached.some((m) => m.id === msg.id)) cached.push(msg);
          setBoundedCache(state.messageCache, cacheKey, cached, 30);
        }
        if (msg.sender_id !== state.user.id) {
          state.unreadDms[peerId] = (state.unreadDms[peerId] || 0) + 1;
          if (state.soundsEnabled) sounds.message();
          showToast(`Nova mensagem de ${msg.display_name}`);
          renderSidebar();
        }
      }
      break;
    }

    case "dm_message_updated": {
      const m = state.messages.find((x) => x.id === data.message_id);
      if (m) {
        m.content = data.content;
        m.edited_at = data.edited_at;
        renderChatMessages(false);
      }
      break;
    }

    case "dm_message_deleted": {
      state.messages = state.messages.filter((x) => x.id !== data.message_id);
      renderChatMessages(false);
      break;
    }

    case "reaction_updated": {
      const m = state.messages.find((x) => x.id === data.message_id);
      if (m) {
        m.reactions = data.reactions;
        renderChatMessages(false);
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
      if (data.channel_id && data.channel_id.startsWith("dm:")) {
        if (state.voiceChannelId === data.channel_id) {
          state.dmVoiceParticipants = data.participants;
          rtc.syncParticipants(data.participants);
          renderVoiceStage();
        }
        break;
      }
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

    case "dm_call_signal": {
      if (data.action === "invite" && data.from_user) {
        openIncomingCallModal(data.from_user);
      } else if (data.action === "decline" && data.from_user) {
        showToast(`${data.from_user.display_name} recusou a chamada.`, "info");
      }
      break;
    }

    case "chat_error": {
      const idx = [...state.messages].reverse().findIndex((m) => String(m.id).startsWith("temp-"));
      if (idx !== -1) {
        state.messages.splice(state.messages.length - 1 - idx, 1);
        renderChatMessages(false);
      }
      if (data.detail) showToast(data.detail, "error");
      break;
    }

    case "voice_mod": {
      if (data.action === "kick") {
        leaveVoiceChannel();
        showToast(`Você foi desconectado da call por ${data.by || "moderação"}.`, "info");
      } else if (data.action === "mute") {
        state.muted = true;
        rtc.setMuted(true);
        wsSend({ type: "voice_state", muted: true });
        renderUserPanel();
        showToast(`Você foi mutado na call por ${data.by || "moderação"}.`, "info");
      }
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
  const submitBtn = $("auth-submit-btn");
  const prevLabel = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = "Conectando...";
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
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = prevLabel;
  }
});

function hideBootLoader() {
  $("boot-loader")?.classList.add("hidden");
}

function showLanding() {
  hideBootLoader();
  $("landing-screen")?.classList.remove("hidden");
  $("auth-screen")?.classList.add("hidden");
  $("app-shell")?.classList.add("hidden");
  const hasToken = Boolean(getToken());
  if ($("landing-login-btn")) {
    $("landing-login-btn").textContent = hasToken ? "Abrir Sherex" : "Entrar";
  }
}

function showAuth(registerMode = false) {
  hideBootLoader();
  state.isRegisterMode = !registerMode;
  toggleAuthMode();
  $("landing-screen")?.classList.add("hidden");
  $("auth-screen")?.classList.remove("hidden");
  $("app-shell")?.classList.add("hidden");
  if (location.pathname !== "/login") {
    history.pushState({}, "", "/login");
  }
}

$("auth-back-home-btn")?.addEventListener("click", () => {
  history.pushState({}, "", "/");
  showLanding();
});

$("landing-login-btn")?.addEventListener("click", () => {
  if (getToken() && state.user) enterApp();
  else if (getToken()) bootstrap(true);
  else showAuth(false);
});

$("landing-open-btn")?.addEventListener("click", () => {
  if (getToken() && state.user) enterApp();
  else if (getToken()) bootstrap(true);
  else showAuth(false);
});

$("landing-register-btn")?.addEventListener("click", () => showAuth(true));
$("landing-footer-btn")?.addEventListener("click", () => {
  if (getToken() && state.user) enterApp();
  else showAuth(true);
});

async function bootstrap(forceEnter = false) {
  const params = new URLSearchParams(location.search);
  const inv = params.get("invite");
  if (inv) {
    localStorage.setItem("sherex_pending_invite", inv.trim().toUpperCase());
    history.replaceState({}, "", location.pathname);
    forceEnter = true;
  }

  const token = getToken();
  if (!token) {
    if (location.pathname === "/login") showAuth(false);
    else showLanding();
    return;
  }

  if (!forceEnter && location.pathname === "/") {
    showLanding();
    try {
      state.user = await api.me();
    } catch {
      // Ignore if offline
    }
    return;
  }

  try {
    await enterApp();
  } catch (err) {
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    if (err && err.status === 401) {
      setToken("");
      showAuth(false);
    } else {
      const bs = $("boot-status");
      if (bs) bs.textContent = "Acordando o servidor, aguarde um instante...";
      setTimeout(() => bootstrap(forceEnter), 2500);
    }
  }
}

async function enterApp() {
  $("landing-screen")?.classList.add("hidden");
  $("auth-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  if (location.pathname !== "/app") {
    history.pushState({}, "", "/app");
  }

  const pendingInvite = localStorage.getItem("sherex_pending_invite");
  if (pendingInvite) {
    localStorage.removeItem("sherex_pending_invite");
    try {
      const joined = await api.joinServer(pendingInvite);
      state.viewMode = "server";
      state.activeServerId = joined.id;
      const firstText = joined.channels.find((c) => c.type === "text");
      state.activeChannelId = firstText ? firstText.id : null;
      saveNavState();
      showToast(`Você entrou em ${joined.name}!`, "success");
    } catch {
      // Ignore invalid invite
    }
  } else {
    try {
      const saved = JSON.parse(localStorage.getItem("sherex_nav") || "null");
      if (saved) {
        state.viewMode = saved.viewMode || "home";
        state.activeServerId = saved.activeServerId || null;
        state.activeChannelId = saved.activeChannelId || null;
        state.activeDmUserId = saved.activeDmUserId || null;
      }
    } catch {
      // Ignore corrupt nav cache
    }
  }

  connectWebSocket();

  const msgPromise =
    state.viewMode === "server" && state.activeChannelId
      ? api.getChannelMessages(state.activeChannelId).catch(() => null)
      : state.viewMode === "home" && state.activeDmUserId
      ? api.getDmMessages(state.activeDmUserId).catch(() => null)
      : Promise.resolve([]);

  const [me, servers, friendsData, initMsgs] = await Promise.all([
    state.user ? Promise.resolve(state.user) : api.me(),
    api.getServers(),
    api.getFriends(),
    msgPromise,
  ]);
  state.user = me;
  state.servers = servers;
  state.friendsData = friendsData;

  if (initMsgs === null) {
    if (state.viewMode === "server") {
      state.viewMode = "home";
      state.activeServerId = null;
      state.activeChannelId = null;
    } else {
      state.activeDmUserId = null;
    }
    state.messages = [];
  } else {
    state.messages = initMsgs;
    if (state.viewMode === "server" && state.activeChannelId) {
      setBoundedCache(state.messageCache, `ch:${state.activeChannelId}`, initMsgs, 30);
    } else if (state.viewMode === "home" && state.activeDmUserId) {
      setBoundedCache(state.messageCache, `dm:${state.activeDmUserId}`, initMsgs, 30);
    }
  }

  hideBootLoader();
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
  renderMobileBottomNav();
}

function renderMobileBottomNav() {
  const nav = $("mobile-bottom-nav");
  if (!nav) return;
  const inServer = state.viewMode === "server";
  const inDm = state.viewMode === "home" && Boolean(state.activeDmUserId);
  const inFriends = state.viewMode === "home" && !state.activeDmUserId;

  nav.innerHTML = `
    <button type="button" class="mobile-nav-btn ${inServer ? "active" : ""}" id="mnav-servers">
      ${icons.speaker}<span>Servidores</span>
    </button>
    <button type="button" class="mobile-nav-btn ${inDm ? "active" : ""}" id="mnav-dms">
      ${icons.chat}<span>Mensagens</span>
    </button>
    <button type="button" class="mobile-nav-btn ${inFriends ? "active" : ""}" id="mnav-friends">
      ${icons.friends}<span>Amigos</span>
    </button>
    <button type="button" class="mobile-nav-btn" id="mnav-you">
      ${icons.members}<span>Você</span>
    </button>
  `;

  $("mnav-servers").onclick = () => {
    if (state.viewMode !== "server" && state.servers.length > 0) {
      selectServer(state.servers[0].id);
    }
    openLeftDrawer();
  };
  $("mnav-dms").onclick = () => {
    state.viewMode = "home";
    hideBootLoader();
  renderAll();
    openLeftDrawer();
  };
  $("mnav-friends").onclick = () => {
    state.viewMode = "home";
    state.activeDmUserId = null;
    closeMobileDrawers();
    hideBootLoader();
  renderAll();
  };
  $("mnav-you").onclick = () => {
    openSettingsModal("profile");
  };
}

function renderServerRail() {
  $("home-rail-btn").classList.toggle("active", state.viewMode === "home");
  const list = $("server-list");
  list.innerHTML = "";

  for (const srv of state.servers) {
    const unreadSum = srv.channels.reduce((acc, c) => acc + (state.unreadChannels[c.id] || 0), 0);
    const item = document.createElement("div");
    item.className = `rail-item ${state.viewMode === "server" && state.activeServerId === srv.id ? "active" : ""} ${unreadSum > 0 ? "has-unread" : ""}`;
    item.dataset.tooltip = srv.name;
    item.innerHTML = `
      <div class="rail-pill"></div>
      <button type="button" class="server-icon" style="background:${escapeHtml(srv.icon_color)}">
        ${serverIconInner(srv)}
      </button>
      ${unreadSum > 0 ? `<span class="rail-unread-badge">${unreadSum > 99 ? "99+" : unreadSum}</span>` : ""}
    `;
    item.addEventListener("click", () => selectServer(srv.id));
    list.appendChild(item);
  }
}

$("home-rail-btn").addEventListener("click", () => {
  state.viewMode = "home";
  state.activeDmUserId = null;
  state.replyTo = null;
  saveNavState();
  hideBootLoader();
  renderAll();
});

async function selectServer(serverId) {
  state.viewMode = "server";
  state.activeServerId = serverId;
  state.replyTo = null;
  const srv = state.servers.find((s) => s.id === serverId);
  const firstText = srv?.channels.find((c) => c.type === "text");
  state.activeChannelId = firstText ? firstText.id : null;
  if (state.activeChannelId) {
    delete state.unreadChannels[state.activeChannelId];
    state.messages = await api.getChannelMessages(state.activeChannelId);
  } else {
    state.messages = [];
  }
  saveNavState();
  hideBootLoader();
  renderAll();
}

function renderSidebar() {
  const container = $("sidebar-content");
  const actionBtn = $("sidebar-action-btn");

  if (state.viewMode === "home") {
    $("sidebar-title").textContent = "Mensagens Diretas";
    $("sidebar-header").onclick = null;
    actionBtn.classList.add("hidden");

    const pendingCount = state.friendsData.incoming.length;
    let html = `
      <div class="channel-item ${!state.activeDmUserId ? "active" : ""}" id="nav-friends-btn">
        <span class="channel-hash icon-inline">${icons.friends}</span>
        <span>Amigos</span>
        ${pendingCount ? `<span class="unread-badge">${pendingCount}</span>` : ""}
      </div>
      <div class="channel-category"><span>MENSAGENS DIRETAS</span></div>
    `;

    for (const f of state.friendsData.friends) {
      const active = state.activeDmUserId === f.id ? "active" : "";
      const unread = state.unreadDms[f.id] || 0;
      html += `
        <div class="dm-item ${active}" data-dm-id="${f.id}">
          <div class="avatar-wrap" style="width:28px;height:28px">
            <div class="avatar" style="background:${escapeHtml(f.avatar_color)};font-size:11px">${avatarInner(f)}</div>
            <span class="status-dot ${f.effective_status}"></span>
          </div>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.display_name)}</span>
          ${unread ? `<span class="unread-badge">${unread}</span>` : ""}
        </div>
      `;
    }
    container.innerHTML = html;

    $("nav-friends-btn")?.addEventListener("click", () => {
      state.activeDmUserId = null;
      state.replyTo = null;
      closeMobileDrawers();
      hideBootLoader();
  renderAll();
    });
    container.querySelectorAll("[data-dm-id]").forEach((el) => {
      el.addEventListener("click", () => openDm(el.dataset.dmId));
    });
    return;
  }

  const srv = state.servers.find((s) => s.id === state.activeServerId);
  if (!srv) return;
  $("sidebar-title").textContent = srv.name;
  actionBtn.classList.remove("hidden");
  actionBtn.title = "Configurações e Convite do Servidor";
  actionBtn.innerHTML = icons.settings;
  actionBtn.onclick = (e) => {
    e.stopPropagation();
    openServerSettingsModal(srv);
  };
  $("sidebar-header").onclick = (e) => {
    if (e.target.closest("#sidebar-action-btn")) return;
    e.stopPropagation();
    openServerDropdown(srv, $("sidebar-header").getBoundingClientRect());
  };

  const textChannels = srv.channels.filter((c) => c.type === "text");
  const voiceChannels = srv.channels.filter((c) => c.type === "voice");
  const isOwner = srv.owner_id === state.user.id;
  const colText = localStorage.getItem(`sherex_col_text_${srv.id}`) === "1";
  const colVoice = localStorage.getItem(`sherex_col_voice_${srv.id}`) === "1";

  let html = `
    <div class="channel-category ${colText ? "collapsed" : ""}" data-toggle-cat="text">
      <span class="cat-left"><span class="cat-chevron">▾</span><span>CANAIS DE TEXTO</span></span>
      ${isOwner ? `<button type="button" data-create-ch="text" title="Criar canal de texto">+</button>` : ""}
    </div>
  `;
  for (const ch of textChannels) {
    const isAct = state.activeChannelId === ch.id;
    const unread = state.unreadChannels[ch.id] || 0;
    if (colText && !isAct && !unread) continue;
    html += `
      <div class="channel-item ${isAct ? "active" : ""} ${unread ? "unread" : ""}" data-text-ch="${ch.id}">
        <span class="channel-hash">#</span>
        <span class="ch-name">${escapeHtml(ch.name)}</span>
        ${unread ? `<span class="unread-badge">${unread}</span>` : ""}
        <span class="ch-actions">
          <button type="button" class="ch-action-btn" data-ch-invite title="Criar Convite">${icons.link}</button>
          ${isOwner ? `<button type="button" class="ch-action-btn" data-ch-edit title="Editar Canal">${icons.settings}</button>` : ""}
        </span>
      </div>
    `;
  }

  html += `
    <div class="channel-category ${colVoice ? "collapsed" : ""}" data-toggle-cat="voice">
      <span class="cat-left"><span class="cat-chevron">▾</span><span>CANAIS DE VOZ</span></span>
      ${isOwner ? `<button type="button" data-create-ch="voice" title="Criar canal de voz">+</button>` : ""}
    </div>
  `;
  for (const ch of voiceChannels) {
    const isAct = state.voiceChannelId === ch.id;
    const participants = (srv.voice_states && srv.voice_states[ch.id]) || [];
    if (colVoice && !isAct && participants.length === 0) continue;
    html += `
      <div class="channel-item ${isAct ? "active" : ""}" data-voice-ch="${ch.id}">
        <span class="channel-hash icon-inline">${icons.speaker}</span>
        <span class="ch-name">${escapeHtml(ch.name)}</span>
        <span class="ch-actions">
          <button type="button" class="ch-action-btn" data-ch-invite title="Criar Convite">${icons.link}</button>
          ${isOwner ? `<button type="button" class="ch-action-btn" data-ch-edit title="Editar Canal">${icons.settings}</button>` : ""}
        </span>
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
            ${p.muted ? `<span class="icon-inline" title="Mutado" style="color:var(--red)">${icons.micOff}</span>` : ""}
            ${p.screen_sharing ? '<span class="live-badge">AO VIVO</span>' : ""}
          </div>
        `
          )
          .join("")}
      </div>
    `;
  }

  container.innerHTML = html;

  container.querySelectorAll("[data-toggle-cat]").forEach((catEl) => {
    catEl.addEventListener("click", (e) => {
      if (e.target.closest("[data-create-ch]")) return;
      const key = `sherex_col_${catEl.dataset.toggleCat}_${srv.id}`;
      const next = localStorage.getItem(key) === "1" ? "0" : "1";
      localStorage.setItem(key, next);
      renderSidebar();
    });
  });
  container.querySelectorAll("[data-ch-invite]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const invUrl = `${location.origin}/?invite=${srv.invite_code}`;
      navigator.clipboard?.writeText(invUrl);
      showToast("Link de convite copiado!", "success");
    });
  });
  container.querySelectorAll("[data-ch-edit]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openServerSettingsModal(srv, "channels");
    });
  });
  container.querySelectorAll("[data-text-ch]").forEach((el) => {
    el.addEventListener("click", () => selectTextChannel(el.dataset.textCh));
  });
  container.querySelectorAll("[data-voice-ch]").forEach((el) => {
    el.addEventListener("click", () => joinVoiceChannel(el.dataset.voiceCh));
  });
  container.querySelectorAll("[data-create-ch]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openCreateChannelModal(el.dataset.createCh);
    });
  });
}

async function selectTextChannel(channelId) {
  state.activeChannelId = channelId;
  state.replyTo = null;
  delete state.unreadChannels[channelId];
  const cacheKey = `ch:${channelId}`;
  const hasCached = state.messageCache.has(cacheKey);
  state.messages = hasCached ? state.messageCache.get(cacheKey) : [];
  state.loadingMessages = !hasCached;
  saveNavState();
  closeMobileDrawers();
  renderSidebar();
  renderMainHeader();
  renderMainBody();

  const fresh = await api.getChannelMessages(channelId);
  state.messageCache.set(cacheKey, fresh);
  state.loadingMessages = false;
  if (state.viewMode === "server" && state.activeChannelId === channelId) {
    state.messages = fresh;
    renderChatMessages(true);
  }
}

async function openDm(friendId) {
  state.viewMode = "home";
  state.activeDmUserId = friendId;
  state.replyTo = null;
  delete state.unreadDms[friendId];
  const cacheKey = `dm:${friendId}`;
  const hasCached = state.messageCache.has(cacheKey);
  state.messages = hasCached ? state.messageCache.get(cacheKey) : [];
  state.loadingMessages = !hasCached;
  saveNavState();
  closeMobileDrawers();
  hideBootLoader();
  renderAll();

  const fresh = await api.getDmMessages(friendId);
  state.messageCache.set(cacheKey, fresh);
  state.loadingMessages = false;
  if (state.viewMode === "home" && state.activeDmUserId === friendId) {
    state.messages = fresh;
    renderChatMessages(true);
  }
}

function renderUserPanel() {
  if (!state.user) return;
  $("my-avatar").innerHTML = avatarInner(state.user);
  $("my-avatar").style.background = state.user.avatar_color;
  const myDot = state.user.status === "invisible" ? "offline" : state.user.status || "online";
  $("my-status-dot").className = `status-dot ${myDot}`;
  $("my-display-name").textContent = state.user.display_name;
  $("my-username").textContent = state.user.custom_status || `@${state.user.username}`;

  $("mic-btn").innerHTML = state.muted || state.deafened ? icons.micOff : icons.mic;
  $("deafen-btn").innerHTML = state.deafened ? icons.headphonesOff : icons.headphones;
  $("settings-btn").innerHTML = icons.settings;

  $("mic-btn").classList.toggle("active-danger", state.muted || state.deafened);
  $("deafen-btn").classList.toggle("active-danger", state.deafened);

  const voiceBar = $("voice-status-bar");
  if (state.voiceChannelId) {
    voiceBar.classList.remove("hidden");
    const connLbl = voiceBar.querySelector(".voice-connected-label");
    if (connLbl) {
      connLbl.textContent = state.wsPingMs ? `Voz conectada • ${state.wsPingMs} ms` : "Voz conectada";
    }
    const ch = findChannelById(state.voiceChannelId);
    $("voice-channel-label").textContent = state.voiceChannelId.startsWith("dm:")
      ? "Chamada Privada"
      : ch
      ? ch.name
      : "Canal de Voz";
    $("voice-camera-btn")?.classList.toggle("active-green", Boolean(rtc.localCameraStream));
    $("voice-screen-btn").classList.toggle("active-green", Boolean(rtc.localScreenStream));
  } else {
    voiceBar.classList.add("hidden");
  }
}

function renderMainHeader() {
  const header = $("main-header");
  const menuBtnHtml = `<button type="button" class="icon-btn mobile-menu-btn" id="mobile-menu-btn" title="Abrir menu">${icons.menu}</button>`;

  if (state.viewMode === "home") {
    if (state.activeDmUserId) {
      const friend = state.friendsData.friends.find((f) => f.id === state.activeDmUserId);
      header.innerHTML = `
        <div class="header-left">
          ${menuBtnHtml}
          ${
            friend
              ? `<div class="avatar-wrap" style="width:24px;height:24px;flex-shrink:0">
                   <div class="avatar" style="background:${escapeHtml(friend.avatar_color || "#5865F2")};font-size:10px">${avatarInner(friend)}</div>
                   <span class="status-dot ${friend.effective_status || "offline"}" style="width:9px;height:9px;border-width:2px"></span>
                 </div>`
              : `<span style="color:var(--text-muted)">@</span>`
          }
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(friend ? friend.display_name : "DM")}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <button type="button" class="icon-btn" id="dm-private-call-btn" title="Iniciar chamada de voz">${icons.phone}</button>
          <button type="button" class="icon-btn" id="open-mentions-btn" title="Caixa de Entrada / Menções">@</button>
          <button type="button" class="icon-btn" id="open-search-btn" title="Buscar (Ctrl+F)">${icons.search}</button>
        </div>
      `;
      $("mobile-menu-btn")?.addEventListener("click", openLeftDrawer);
      $("open-mentions-btn")?.addEventListener("click", openMentionsModal);
      $("open-search-btn")?.addEventListener("click", openSearchModal);
      $("dm-private-call-btn")?.addEventListener("click", () => {
        if (friend) startDmCall(friend);
      });
      return;
    }

    const pendingCount = state.friendsData.incoming.length;
    header.innerHTML = `
      <div class="header-left">
        ${menuBtnHtml}
        <span class="icon-inline" style="flex-shrink:0">${icons.friends} <span>Amigos</span></span>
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
    $("mobile-menu-btn")?.addEventListener("click", openLeftDrawer);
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
      ${menuBtnHtml}
      <span style="color:var(--channel-icon);font-size:20px">#</span>
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(ch ? ch.name : "canal")}</span>
      ${ch?.topic ? `<span class="btn-label-desktop" style="color:var(--text-muted);font-size:13px;font-weight:400;border-left:1px solid var(--divider);padding-left:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px" title="${escapeHtml(ch.topic)}">${escapeHtml(ch.topic)}</span>` : ""}
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
      <button type="button" class="icon-btn" id="open-pins-btn" title="Mensagens Fixadas">${icons.pin}</button>
      <button type="button" class="icon-btn" id="copy-invite-header-btn" title="Copiar link de convite (${escapeHtml(srv?.invite_code || "")})">${icons.link}</button>
      <button type="button" class="icon-btn ${state.showMembers ? "is-active" : ""}" id="toggle-members-btn" title="Mostrar/Ocultar Lista de Membros">${icons.members}</button>
      <button type="button" class="icon-btn" id="open-mentions-btn" title="Caixa de Entrada / Menções" style="font-weight:700">@</button>
      <button type="button" class="icon-btn" id="open-search-btn" title="Buscar (Ctrl+F)">${icons.search}</button>
    </div>
  `;
  $("mobile-menu-btn")?.addEventListener("click", openLeftDrawer);
  $("open-mentions-btn")?.addEventListener("click", openMentionsModal);
  $("open-search-btn")?.addEventListener("click", openSearchModal);
  $("open-pins-btn")?.addEventListener("click", () => openPinnedMessagesModal());
  $("copy-invite-header-btn")?.addEventListener("click", () => {
    const invUrl = `${location.origin}/?invite=${srv?.invite_code || ""}`;
    navigator.clipboard?.writeText(invUrl);
    showToast(`Link de convite copiado: ${invUrl}`, "success");
  });
  $("toggle-members-btn")?.addEventListener("click", () => {
    if (isMobileViewport()) {
      openMembersDrawer();
    } else {
      state.showMembers = !state.showMembers;
      renderMembersSidebar();
    }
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
  const roleGroups = new Map();
  const plainOnline = [];
  for (const m of online) {
    if (m.role_name) {
      if (!roleGroups.has(m.role_name)) roleGroups.set(m.role_name, []);
      roleGroups.get(m.role_name).push(m);
    } else {
      plainOnline.push(m);
    }
  }

  const renderRow = (m, isOff) => `
    <div class="member-row ${isOff ? "offline" : ""}" data-member-id="${m.id}">
      <div class="avatar-wrap">
        <div class="avatar" style="background:${escapeHtml(m.avatar_color)}">${avatarInner(m)}</div>
        <span class="status-dot ${m.effective_status}"></span>
      </div>
      <div style="min-width:0">
        <div style="font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${m.role_color ? escapeHtml(m.role_color) : "inherit"}">
          ${escapeHtml(m.display_name)}${m.role_name ? `<span class="role-badge">${escapeHtml(m.role_name)}</span>` : ""}
        </div>
        ${m.custom_status ? `<div style="font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(m.custom_status)}</div>` : ""}
      </div>
    </div>
  `;

  let mHtml = "";
  for (const [roleName, members] of roleGroups.entries()) {
    mHtml += `<div class="member-group-title">${escapeHtml(roleName.toUpperCase())} — ${members.length}</div>`;
    mHtml += members.map((m) => renderRow(m, false)).join("");
  }
  if (plainOnline.length > 0 || roleGroups.size === 0) {
    mHtml += `<div class="member-group-title">ONLINE — ${plainOnline.length}</div>`;
    mHtml += plainOnline.map((m) => renderRow(m, false)).join("");
  }
  mHtml += `<div class="member-group-title">OFFLINE — ${offline.length}</div>`;
  mHtml += offline.map((m) => renderRow(m, true)).join("");
  sidebar.innerHTML = mHtml;

  sidebar.querySelectorAll("[data-member-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const m = srv.members.find((x) => x.id === row.dataset.memberId);
      if (m) openUserProfileCard(m);
    });
  });
}

function openUserProfileCard(userObj) {
  if (!userObj) return;
  const isMe = state.user && userObj.id === state.user.id;
  const isFriend = state.friendsData.friends.some((f) => f.id === userObj.id);
  const statusLabels = { online: "Online", idle: "Ausente", dnd: "Não Perturbe", offline: "Offline", invisible: "Offline" };
  const st = userObj.effective_status || userObj.status || "offline";
  const bannerColor = escapeHtml(userObj.avatar_color || "#5865F2");
  const bannerSafe = safeUploadPath(userObj.banner_url || "");
  const bannerStyle = bannerSafe
    ? `background-color:${bannerColor};background-image:url('${escapeHtml(bannerSafe)}')`
    : `background:${bannerColor}`;
  const noteKey = `sherex_note_${userObj.id}`;
  const savedNote = localStorage.getItem(noteKey) || "";
  const memberSince = userObj.created_at
    ? new Date(userObj.created_at).toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" })
    : "Membro do Sherex";

  openModal(`
    <div class="dc-user-card" style="margin:-24px;width:calc(100% + 48px);max-width:none;border:none">
      <div class="dc-user-card-banner" style="${bannerStyle}">
        ${!isMe ? `<button type="button" class="dc-card-more-btn" id="card-more-btn" title="Mais opções">•••</button>
                   <div class="dc-card-more-menu hidden" id="card-more-menu"></div>` : ""}
      </div>
      <div class="dc-user-card-avatar-wrap">
        <div class="avatar" style="background:${bannerColor}">${avatarInner(userObj)}</div>
        <span class="status-dot ${st}"></span>
      </div>
      <div class="dc-user-card-inner">
        <div class="dc-user-card-name" style="color:${userObj.role_color ? escapeHtml(userObj.role_color) : "var(--text-primary)"}">${escapeHtml(userObj.display_name)}</div>
        <div class="dc-user-card-handle">
          @${escapeHtml(userObj.username)}${userObj.pronouns ? ` • ${escapeHtml(userObj.pronouns)}` : ""} • ${statusLabels[st] || "Offline"}
        </div>
        ${userObj.custom_status ? `<div style="margin-top:6px;font-size:13px;color:var(--text-secondary)">${escapeHtml(userObj.custom_status)}</div>` : ""}
        <div class="dc-badge-row" id="card-badges-row"></div>

        <div class="dc-card-tabs">
          <button type="button" class="dc-card-tab active" data-ctab="about">Sobre Mim</button>
          ${!isMe ? `<button type="button" class="dc-card-tab" data-ctab="mutual_friends" id="ctab-mf-btn">Amigos em Comum</button>
                     <button type="button" class="dc-card-tab" data-ctab="mutual_servers" id="ctab-ms-btn">Servidores em Comum</button>` : ""}
        </div>

        <div id="card-tab-about">
          ${
            userObj.about_me
              ? `<div class="dc-card-subhead">SOBRE MIM</div>
                 <div style="font-size:13px;color:var(--text-secondary);line-height:1.4">${formatMessageText(userObj.about_me)}</div>`
              : ""
          }
          <div class="dc-card-subhead">MEMBRO DESDE</div>
          <div style="font-size:12px;color:var(--text-secondary)">${escapeHtml(memberSince)}</div>
          ${
            userObj.role_name
              ? `<div class="dc-card-subhead">CARGOS</div>
                 <div><span class="dc-role-pill"><span class="dc-role-dot" style="background:${escapeHtml(userObj.role_color || "#99AAB5")}"></span>${escapeHtml(userObj.role_name)}</span></div>`
              : ""
          }
          <div class="dc-card-subhead">NOTA</div>
          <input type="text" class="dc-note-input" id="card-note-input" maxlength="200" placeholder="Clique para adicionar uma nota" value="${escapeHtml(savedNote)}" />
        </div>
        <div id="card-tab-mutual_friends" class="dc-mutual-list hidden"><span style="font-size:12px;color:var(--text-muted)">Carregando...</span></div>
        <div id="card-tab-mutual_servers" class="dc-mutual-list hidden"><span style="font-size:12px;color:var(--text-muted)">Carregando...</span></div>

        ${
          isMe
            ? `<div style="display:flex;gap:8px;margin-top:12px">
                 <button type="button" class="btn-blurple btn-sm w-full" id="card-edit-me-btn">Editar Perfil</button>
                 <button type="button" class="btn-ghost btn-sm" id="card-close-btn">Fechar</button>
               </div>`
            : isFriend
            ? `<form id="card-quick-dm-form">
                 <input type="text" class="dc-quick-dm-input" id="card-quick-dm-input" placeholder="Conversar com @${escapeHtml(userObj.username)}" autocomplete="off" />
               </form>
               <div style="display:flex;gap:8px;margin-top:10px">
                 <button type="button" class="btn-green btn-sm icon-inline" style="flex:1" id="card-call-btn">${icons.phone} <span>Ligar</span></button>
                 <button type="button" class="btn-ghost btn-sm icon-inline" style="flex:1" id="card-dm-btn">${icons.chat} <span>Abrir Chat</span></button>
                 <button type="button" class="btn-ghost btn-sm" id="card-close-btn">Fechar</button>
               </div>`
            : `<div style="display:flex;gap:8px;margin-top:12px">
                 <button type="button" class="btn-green btn-sm" style="flex:1" id="card-add-friend-btn">Adicionar Amigo</button>
                 <button type="button" class="btn-ghost btn-sm" id="card-close-btn">Fechar</button>
               </div>`
        }
      </div>
    </div>
  `);

  document.querySelectorAll("[data-ctab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-ctab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      ["about", "mutual_friends", "mutual_servers"].forEach((t) => {
        $(`card-tab-${t}`)?.classList.toggle("hidden", btn.dataset.ctab !== t);
      });
    });
  });

  if (!isMe && $("ctab-ms-btn") && $("card-tab-mutual_servers")) {
    const localMs = state.servers.filter((s) => s.members.some((m) => m.id === userObj.id));
    $("ctab-ms-btn").textContent = `Servidores (${localMs.length})`;
    $("card-tab-mutual_servers").innerHTML = localMs.length
      ? localMs.map((s) => `<div class="dc-mutual-row"><div class="server-icon" style="width:24px;height:24px;font-size:10px;border-radius:8px;background:${escapeHtml(s.icon_color)}">${serverIconInner(s)}</div><span>${escapeHtml(s.name)}</span></div>`).join("")
      : `<span style="font-size:12px;color:var(--text-muted)">Nenhum servidor em comum.</span>`;
  }

  $("card-note-input")?.addEventListener("input", (e) => {
    const val = e.target.value;
    if (val) localStorage.setItem(noteKey, val);
    else localStorage.removeItem(noteKey);
  });
  $("card-close-btn")?.addEventListener("click", closeModal);
  $("card-edit-me-btn")?.addEventListener("click", () => {
    closeModal();
    openSettingsModal("profile");
  });
  $("card-dm-btn")?.addEventListener("click", () => {
    closeModal();
    openDm(userObj.id);
  });
  $("card-quick-dm-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("card-quick-dm-input")?.value.trim();
    if (!text) {
      closeModal();
      openDm(userObj.id);
      return;
    }
    try {
      await api.sendDmMessage(userObj.id, { content: text });
      closeModal();
      openDm(userObj.id);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  $("card-call-btn")?.addEventListener("click", () => {
    closeModal();
    startDmCall(userObj);
  });
  $("card-add-friend-btn")?.addEventListener("click", async () => {
    try {
      const res = await api.addFriend(userObj.username);
      showToast(res.status === "accepted" ? "Agora vocês são amigos!" : "Pedido de amizade enviado!", "success");
      state.friendsData = await api.getFriends();
      closeModal();
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  api.getUserProfile(userObj.id).then((prof) => {
    if (!$("card-badges-row")) return;
    if (prof.badges?.length) {
      $("card-badges-row").innerHTML = prof.badges
        .map((b) => `<span class="dc-badge-pill">${escapeHtml(b.label)}</span>`)
        .join("");
    }
    if (!isMe && $("card-tab-mutual_friends") && $("card-tab-mutual_servers")) {
      const mf = prof.mutual_friends || [];
      const ms = prof.mutual_servers || [];
      $("ctab-mf-btn").textContent = `Amigos (${mf.length})`;
      $("ctab-ms-btn").textContent = `Servidores (${ms.length})`;
      $("card-tab-mutual_friends").innerHTML = mf.length
        ? mf.map((f) => `<div class="dc-mutual-row"><div class="avatar" style="width:24px;height:24px;font-size:10px;background:${escapeHtml(f.avatar_color)}">${avatarInner(f)}</div><span>${escapeHtml(f.display_name)}</span></div>`).join("")
        : `<span style="font-size:12px;color:var(--text-muted)">Nenhum amigo em comum.</span>`;
      $("card-tab-mutual_servers").innerHTML = ms.length
        ? ms.map((s) => `<div class="dc-mutual-row"><div class="server-icon" style="width:24px;height:24px;font-size:10px;border-radius:8px;background:${escapeHtml(s.icon_color)}">${serverIconInner(s)}</div><span>${escapeHtml(s.name)}</span></div>`).join("")
        : `<span style="font-size:12px;color:var(--text-muted)">Nenhum servidor em comum.</span>`;

      const menu = $("card-more-menu");
      if (menu) {
        menu.innerHTML = `
          ${isFriend ? `<button type="button" class="ctx-item danger" id="card-rem-friend-btn">Remover Amigo</button>` : ""}
          <button type="button" class="ctx-item danger" id="card-block-btn">${prof.is_blocked ? "Desbloquear" : "Bloquear Usuário"}</button>
          <button type="button" class="ctx-item" id="card-copy-id-btn">Copiar ID</button>
        `;
        $("card-more-btn").onclick = (e) => {
          e.stopPropagation();
          menu.classList.toggle("hidden");
        };
        $("card-copy-id-btn")?.addEventListener("click", () => {
          navigator.clipboard?.writeText(userObj.id);
          menu.classList.add("hidden");
          showToast("ID copiado!", "success");
        });
        $("card-rem-friend-btn")?.addEventListener("click", async () => {
          await api.removeFriend(userObj.id);
          state.friendsData = await api.getFriends();
          closeModal();
          hideBootLoader();
  renderAll();
          showToast("Amizade removida.", "info");
        });
        $("card-block-btn")?.addEventListener("click", async () => {
          if (prof.is_blocked) {
            await api.unblockUser(userObj.id);
            showToast("Usuário desbloqueado.", "info");
          } else {
            await api.blockUser(userObj.id);
            state.friendsData = await api.getFriends();
            showToast("Usuário bloqueado.", "info");
          }
          closeModal();
          hideBootLoader();
  renderAll();
        });
      }
    }
  }).catch(() => {});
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
        renderMainHeader();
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
          ? `<div class="empty-state">${icons.friends}<strong>Ninguém por aqui ainda</strong><span>Quando você tiver amigos ou pedidos nesta aba, eles aparecerão aqui.</span></div>`
          : list
              .map(
                (u) => `
          <div class="friend-row">
            <div class="friend-info">
              <div class="avatar-wrap">
                <div class="avatar" style="background:${escapeHtml(u.avatar_color)}">${avatarInner(u)}</div>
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
                  : `<button type="button" class="icon-btn" data-open-dm="${u.id}" title="Mensagem">${icons.chat}</button>
                     <button type="button" class="icon-btn" data-call-friend="${u.id}" title="Ligar">${icons.phone}</button>
                     <button type="button" class="icon-btn danger" data-remove-friend="${u.id}" title="Remover amigo">${icons.close}</button>`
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
  container.querySelectorAll("[data-call-friend]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const friend = state.friendsData.friends.find((f) => f.id === btn.dataset.callFriend);
      if (friend) startDmCall(friend);
    });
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
  const activeFriend = isDm ? state.friendsData.friends.find((f) => f.id === state.activeDmUserId) : null;
  const activeSrv = !isDm ? state.servers.find((s) => s.id === state.activeServerId) : null;
  const activeCh = activeSrv?.channels.find((c) => c.id === state.activeChannelId);
  const placeholder = isDm
    ? `Conversar com @${activeFriend ? activeFriend.username : "DM"}`
    : `Conversar em #${activeCh ? activeCh.name : "canal"}`;

  container.innerHTML = `
    <div class="chat-messages" id="chat-messages"></div>
    <div class="typing-indicator" id="typing-indicator"></div>
    <div class="chat-input-wrap chat-input-container">
      <button type="button" id="jump-present-btn" class="jump-present-btn hidden">Novas mensagens abaixo ↓</button>
      <div id="reply-banner" class="reply-banner hidden"></div>
      <div id="mention-popup" class="mention-popup hidden"></div>
      <div id="emoji-picker" class="emoji-picker hidden">
        ${EMOJIS.map((em) => `<button type="button" data-pick-emoji="${em}">${em}</button>`).join("")}
      </div>
      <form class="chat-input-box" id="chat-form">
        <label class="icon-btn" title="Enviar imagem ou arquivo" style="cursor:pointer">
          ${icons.plusCircle}
          <input type="file" id="chat-file-input" class="hidden" />
        </label>
        <input type="text" id="chat-input" placeholder="${placeholder}" autocomplete="off" />
        <button type="button" id="emoji-toggle-btn" class="icon-btn" title="Emojis">${icons.smile}</button>
        <button type="submit" class="btn-blurple btn-sm">Enviar</button>
      </form>
    </div>
  `;

  renderReplyBanner();
  renderChatMessages(true);

  $("jump-present-btn")?.addEventListener("click", () => {
    const box = $("chat-messages");
    if (box) {
      box.scrollTop = box.scrollHeight;
      $("jump-present-btn").classList.add("hidden");
    }
  });

  $("chat-messages")?.addEventListener("scroll", () => {
    const box = $("chat-messages");
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 90) {
      $("jump-present-btn")?.classList.add("hidden");
    }
  });

  const input = $("chat-input");
  const mPop = $("mention-popup");
  let mIdx = 0;

  const insertMention = (username) => {
    const pos = input.selectionStart || input.value.length;
    const before = input.value.slice(0, pos);
    const after = input.value.slice(pos);
    const replaced = before.replace(/@([a-zA-Z0-9_.-]*)$/, `@${username} `);
    input.value = replaced + after;
    mPop?.classList.add("hidden");
    input.focus();
  };

  const updateMentionPopup = () => {
    if (!mPop || isDm) {
      mPop?.classList.add("hidden");
      return;
    }
    const pos = input.selectionStart || input.value.length;
    const before = input.value.slice(0, pos);
    const match = before.match(/(?:^|\s)@([a-zA-Z0-9_.-]*)$/);
    const srv = state.servers.find((s) => s.id === state.activeServerId);
    if (!match || !srv) {
      mPop.classList.add("hidden");
      return;
    }
    const q = match[1].toLowerCase();
    const hits = srv.members
      .filter((m) => m.username.toLowerCase().includes(q) || m.display_name.toLowerCase().includes(q))
      .slice(0, 6);
    if (!hits.length) {
      mPop.classList.add("hidden");
      return;
    }
    mIdx = Math.min(mIdx, hits.length - 1);
    mPop.innerHTML = hits
      .map(
        (m, idx) => `
      <button type="button" class="mention-opt ${idx === mIdx ? "selected" : ""}" data-mention-user="${escapeHtml(m.username)}">
        <div class="avatar" style="width:22px;height:22px;font-size:10px;background:${escapeHtml(m.avatar_color)}">${avatarInner(m)}</div>
        <span><strong>${escapeHtml(m.display_name)}</strong> <span style="opacity:0.75">@${escapeHtml(m.username)}</span></span>
      </button>
    `
      )
      .join("");
    mPop.classList.remove("hidden");
    mPop.querySelectorAll("[data-mention-user]").forEach((btn) => {
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        insertMention(btn.dataset.mentionUser);
      });
    });
  };

  input.addEventListener("keydown", (e) => {
    if (mPop && !mPop.classList.contains("hidden")) {
      const opts = mPop.querySelectorAll("[data-mention-user]");
      if (e.key === "ArrowDown" && opts.length) {
        e.preventDefault();
        mIdx = (mIdx + 1) % opts.length;
        updateMentionPopup();
        return;
      }
      if (e.key === "ArrowUp" && opts.length) {
        e.preventDefault();
        mIdx = (mIdx - 1 + opts.length) % opts.length;
        updateMentionPopup();
        return;
      }
      if ((e.key === "Tab" || e.key === "Enter") && opts[mIdx]) {
        e.preventDefault();
        insertMention(opts[mIdx].dataset.mentionUser);
        return;
      }
    }
    if (e.key === "ArrowUp" && input.value === "") {
      const mine = [...state.messages]
        .reverse()
        .find((m) => (m.author_id || m.sender_id) === state.user.id && !String(m.id).startsWith("temp-"));
      if (mine) {
        e.preventDefault();
        openEditMessageModal(mine.id);
      }
    } else if (e.key === "Escape") {
      if (state.replyTo) {
        state.replyTo = null;
        renderReplyBanner();
      } else {
        $("emoji-picker")?.classList.add("hidden");
      }
    }
  });
  let lastTypingSent = 0;
  input.addEventListener("input", () => {
    updateMentionPopup();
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

  $("emoji-toggle-btn").addEventListener("click", () => {
    $("emoji-picker").classList.toggle("hidden");
  });
  $("emoji-picker").querySelectorAll("[data-pick-emoji]").forEach((btn) => {
    btn.addEventListener("click", () => {
      input.value += btn.dataset.pickEmoji;
      $("emoji-picker").classList.add("hidden");
      input.focus();
    });
  });

  $("chat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = input.value.trim();
    if (!content) return;
    const replyToObj = state.replyTo;
    const reply_to_id = replyToObj ? replyToObj.id : "";
    input.value = "";
    state.replyTo = null;
    renderReplyBanner();

    // Optimistic instant render (0ms)
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const optimisticMsg = {
      id: tempId,
      channel_id: isDm ? null : state.activeChannelId,
      author_id: state.user.id,
      sender_id: state.user.id,
      content,
      attachment_url: "",
      attachment_name: "",
      reply_to_id,
      reply_to: replyToObj || null,
      reactions: [],
      is_pinned: 0,
      edited_at: "",
      created_at: new Date().toISOString(),
      username: state.user.username,
      display_name: state.user.display_name,
      avatar_color: state.user.avatar_color,
      avatar_url: state.user.avatar_url || "",
    };
    state.messages.push(optimisticMsg);
    renderChatMessages(true);

    try {
      if (state.ws && state.ws.readyState === WebSocket.OPEN && !reply_to_id) {
        wsSend({
          type: "chat_send",
          content,
          channel_id: isDm ? null : state.activeChannelId,
          dm_user_id: isDm ? state.activeDmUserId : null,
        });
        const cacheKey = isDm ? `dm:${state.activeDmUserId}` : `ch:${state.activeChannelId}`;
        setBoundedCache(state.messageCache, cacheKey, state.messages, 30);
        return;
      }

      const saved = isDm
        ? await api.sendDmMessage(state.activeDmUserId, { content, reply_to_id })
        : await api.sendChannelMessage(state.activeChannelId, { content, reply_to_id });

      const idx = state.messages.findIndex((m) => m.id === tempId);
      if (state.messages.some((m) => m.id === saved.id)) {
        if (idx !== -1) state.messages.splice(idx, 1);
      } else if (idx !== -1) {
        state.messages[idx] = saved;
      } else {
        state.messages.push(saved);
      }
      const cacheKey = isDm ? `dm:${state.activeDmUserId}` : `ch:${state.activeChannelId}`;
      setBoundedCache(state.messageCache, cacheKey, state.messages, 30);
      renderChatMessages(false);
    } catch (err) {
      state.messages = state.messages.filter((m) => m.id !== tempId);
      renderChatMessages(false);
      showToast(err.message, "error");
    }
  });

  $("chat-file-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const uploaded = await api.uploadFile(file);
      const reply_to_id = state.replyTo ? state.replyTo.id : "";
      const body = {
        content: input.value.trim(),
        attachment_url: uploaded.url,
        attachment_name: uploaded.name,
        reply_to_id,
      };
      input.value = "";
      state.replyTo = null;
      renderReplyBanner();
      if (isDm) await api.sendDmMessage(state.activeDmUserId, body);
      else await api.sendChannelMessage(state.activeChannelId, body);
    } catch (err) {
      showToast("Erro ao enviar arquivo: " + err.message, "error");
    }
  });
}

function renderReplyBanner() {
  const banner = $("reply-banner");
  if (!banner) return;
  if (!state.replyTo) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }
  banner.classList.remove("hidden");
  banner.innerHTML = `
    <span>Respondendo a <strong>${escapeHtml(state.replyTo.display_name)}</strong></span>
    <button type="button" id="cancel-reply-btn" class="icon-btn" title="Cancelar">${icons.close}</button>
  `;
  $("cancel-reply-btn")?.addEventListener("click", () => {
    state.replyTo = null;
    renderReplyBanner();
  });
}

function buildMessageHtml(m, { isDm, isSrvOwner, compact }) {
  const authorId = m.author_id || m.sender_id;
  const isMine = authorId === state.user.id;
  const canDelete = isMine || (!isDm && isSrvOwner);
  const safeAttachment = safeUploadPath(m.attachment_url);
  const isImg = safeAttachment && /\.(png|jpe?g|gif|webp)$/i.test(safeAttachment);
  const attachmentHtml = safeAttachment
    ? `<div class="msg-attachment">${
        isImg
          ? `<img src="${escapeHtml(safeAttachment)}" alt="${escapeHtml(m.attachment_name)}" />`
          : `<a class="file-chip" href="${escapeHtml(safeAttachment)}" target="_blank" rel="noopener noreferrer">📎 ${escapeHtml(m.attachment_name || "Arquivo")}</a>`
      }</div>`
    : "";
  const replyHtml = m.reply_to
    ? `<div class="msg-reply-ref"><span class="icon-inline">${icons.reply}</span> <strong>${escapeHtml(m.reply_to.display_name)}</strong>: ${escapeHtml(m.reply_to.content || "[anexo]")}</div>`
    : "";
  const reactions = m.reactions || [];
  const reactionsHtml = reactions.length
    ? `<div class="msg-reactions">
        ${reactions
          .map((r) => {
            const mine = r.users && r.users.includes(state.user.id);
            return `<button type="button" class="reaction-pill ${mine ? "mine" : ""}" data-react-msg="${m.id}" data-react-emoji="${escapeHtml(r.emoji)}">${escapeHtml(r.emoji)} ${r.count}</button>`;
          })
          .join("")}
      </div>`
    : "";
  const actionsHtml = `
    <div class="msg-actions">
      <button type="button" data-reply-msg="${m.id}" title="Responder">${icons.reply}</button>
      <button type="button" data-quick-react="${m.id}" title="Reagir">${icons.smile}</button>
      ${!isDm ? `<button type="button" data-pin-msg="${m.id}" title="${m.is_pinned ? "Desafixar" : "Fixar"}">${icons.pin}</button>` : ""}
      ${isMine ? `<button type="button" data-edit-msg="${m.id}" title="Editar">${icons.edit}</button>` : ""}
      ${canDelete ? `<button type="button" data-del-msg="${m.id}" title="Apagar">${icons.trash}</button>` : ""}
    </div>
  `;
  const editedTag = m.edited_at ? `<span class="msg-edited">(editado)</span>` : "";
  const pinTag = m.is_pinned ? `<span class="msg-pin-tag icon-inline">${icons.pin} fixada</span>` : "";
  const mentionedClass = isMentioningMe(m.content) ? "mentioned" : "";
  const renderedContent = m.content ? formatMessageText(m.content) : "";
  const urlMatch = m.content ? m.content.match(/https?:\/\/[^\s<>"']+/i) : null;
  const linkEmbedHtml = urlMatch
    ? `<div class="dc-link-embed" data-link-preview="${escapeHtml(urlMatch[0])}"></div>`
    : "";

  if (compact) {
    return `
      <div class="msg-group compact ${mentionedClass}" data-msg-id="${m.id}">
        ${actionsHtml}
        <div class="msg-content-wrap">
          ${renderedContent ? `<div class="msg-text">${renderedContent}${editedTag}${pinTag}</div>` : ""}
          ${linkEmbedHtml}
          ${attachmentHtml}
          ${reactionsHtml}
        </div>
      </div>
    `;
  }
  return `
    <div class="msg-group ${mentionedClass}" data-msg-id="${m.id}">
      ${actionsHtml}
      <div class="msg-avatar" data-profile-uid="${authorId}" style="cursor:pointer;background:${escapeHtml(m.avatar_color)}">${avatarInner(m)}</div>
      <div class="msg-content-wrap">
        ${replyHtml}
        <div class="msg-header">
          <span class="msg-author" data-profile-uid="${authorId}" style="cursor:pointer;${m.role_color ? `color:${escapeHtml(m.role_color)}` : ""}">${escapeHtml(m.display_name)}</span>
          <span class="msg-time">${formatTime(m.created_at)}</span>
          ${pinTag}
        </div>
        ${renderedContent ? `<div class="msg-text">${renderedContent}${editedTag}</div>` : ""}
        ${linkEmbedHtml}
        ${attachmentHtml}
        ${reactionsHtml}
      </div>
    </div>
  `;
}

function bindMessageContainerEvents(box, isDm) {
  if (!box.dataset.msgDelegated) {
    box.dataset.msgDelegated = "1";
    box.addEventListener("contextmenu", (e) => {
      const grp = e.target.closest(".msg-group");
      if (!grp) return;
      e.preventDefault();
      const msgId = grp.dataset.msgId || grp.querySelector("[data-reply-msg]")?.dataset.replyMsg;
      const m = msgId ? state.messages.find((x) => x.id === msgId) : null;
      if (m) openMessageContextMenu(m, e.clientX, e.clientY);
    });
    box.addEventListener("click", async (e) => {
      const profEl = e.target.closest("[data-profile-uid]");
      if (profEl) {
        e.stopPropagation();
        const uid = profEl.dataset.profileUid;
        const srv = state.servers.find((s) => s.id === state.activeServerId);
        const member = srv?.members.find((x) => x.id === uid) || state.friendsData.friends.find((x) => x.id === uid);
        const msgUser = state.messages.find((x) => (x.author_id || x.sender_id) === uid);
        openUserProfileCard(member || (msgUser ? { id: uid, ...msgUser } : null));
        return;
      }
      const replyBtn = e.target.closest("[data-reply-msg]");
      if (replyBtn) {
        const m = state.messages.find((x) => x.id === replyBtn.dataset.replyMsg);
        if (m) {
          state.replyTo = { id: m.id, display_name: m.display_name, content: m.content };
          renderReplyBanner();
          $("chat-input")?.focus();
        }
        return;
      }
      const quickReactBtn = e.target.closest("[data-quick-react]");
      if (quickReactBtn) {
        openQuickReactModal(quickReactBtn.dataset.quickReact);
        return;
      }
      const reactBtn = e.target.closest("[data-react-msg]");
      if (reactBtn) {
        await api.toggleReaction(reactBtn.dataset.reactMsg, reactBtn.dataset.reactEmoji);
        return;
      }
      const editBtn = e.target.closest("[data-edit-msg]");
      if (editBtn) {
        openEditMessageModal(editBtn.dataset.editMsg);
        return;
      }
      const pinBtn = e.target.closest("[data-pin-msg]");
      if (pinBtn) {
        const res = await api.togglePinMessage(state.activeChannelId, pinBtn.dataset.pinMsg);
        showToast(res.is_pinned ? "Mensagem fixada!" : "Mensagem desafixada.", "info");
        return;
      }
      const delBtn = e.target.closest("[data-del-msg]");
      if (delBtn) {
        const id = delBtn.dataset.delMsg;
        if (state.viewMode === "home") await api.deleteDmMessage(state.activeDmUserId, id);
        else await api.deleteChannelMessage(state.activeChannelId, id);
        return;
      }
      const img = e.target.closest(".msg-attachment img");
      if (img) {
        e.stopPropagation();
        const src = img.getAttribute("src") || "";
        openModal(
          `<div class="lightbox-wrap"><img src="${escapeHtml(src)}" alt="${escapeHtml(img.alt || "")}" /><div style="display:flex;gap:10px"><a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer" class="btn-ghost btn-sm" style="text-decoration:none">Abrir original</a><button type="button" class="btn-blurple btn-sm" id="close-lightbox-btn">Fechar</button></div></div>`,
          true
        );
        $("close-lightbox-btn")?.addEventListener("click", closeModal);
        return;
      }
      const grp = e.target.closest(".msg-group");
      if (grp && !e.target.closest("button, a")) {
        const wasSelected = grp.classList.contains("selected");
        box.querySelectorAll(".msg-group.selected").forEach((x) => x.classList.remove("selected"));
        if (!wasSelected) grp.classList.add("selected");
      }
    });
  }

  box.querySelectorAll("[data-link-preview]:not([data-lp-bound])").forEach(async (el) => {
    el.dataset.lpBound = "1";
    const url = el.dataset.linkPreview;
    if (!url) return;
    if (!window._sherexLinkCache) window._sherexLinkCache = new Map();
    let info = window._sherexLinkCache.get(url);
    if (!info) {
      try {
        info = await api.getLinkPreview(url);
        setBoundedCache(window._sherexLinkCache, url, info, 100);
      } catch {
        el.remove();
        return;
      }
    }
    if (!info || (!info.title && !info.description)) {
      el.remove();
      return;
    }
    el.innerHTML = `
      ${info.site ? `<div class="dc-link-embed-site">${escapeHtml(info.site)}</div>` : ""}
      <a class="dc-link-embed-title" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(info.title || url)}</a>
      ${info.description ? `<div class="dc-link-embed-desc">${escapeHtml(info.description)}</div>` : ""}
    `;
  });
}

function renderChatMessages(scrollBottom = false) {
  const box = $("chat-messages");
  if (!box) return;
  box.classList.toggle("compact-chat", state.compactChat);

  const prevScrollTop = box.scrollTop;
  const wasNearBottom =
    box.scrollHeight <= box.clientHeight ||
    box.scrollHeight - box.scrollTop - box.clientHeight < 140;

  if (state.loadingMessages && state.messages.length === 0) {
    box.innerHTML = Array.from({ length: 4 })
      .map(
        (_, i) => `
      <div class="skeleton-msg">
        <div class="skeleton-circle"></div>
        <div class="skeleton-lines">
          <div class="skeleton-line" style="width:${25 + (i % 2) * 15}%"></div>
          <div class="skeleton-line" style="width:${60 + (i % 3) * 12}%"></div>
        </div>
      </div>`
      )
      .join("");
    return;
  }

  const isDm = state.viewMode === "home";
  const srv = !isDm ? state.servers.find((s) => s.id === state.activeServerId) : null;
  const isSrvOwner = srv && srv.owner_id === state.user.id;
  const ch = srv?.channels.find((c) => c.id === state.activeChannelId);
  const friend = isDm ? state.friendsData.friends.find((f) => f.id === state.activeDmUserId) : null;

  const welcomeHtml = isDm
    ? `
      <div class="chat-welcome">
        <div class="dc-welcome-dm-avatar" style="background:${escapeHtml(friend?.avatar_color || "#5865F2")}">${friend ? avatarInner(friend) : "@"}</div>
        <h2>${escapeHtml(friend ? friend.display_name : "Mensagem Direta")}</h2>
        <p>Este é o começo do seu histórico de mensagens diretas com <strong>@${escapeHtml(friend ? friend.username : "usuário")}</strong>.</p>
      </div>
    `
    : `
      <div class="chat-welcome">
        <div class="dc-welcome-badge">#</div>
        <h2>Bem-vindo(a) a #${escapeHtml(ch ? ch.name : "canal")}!</h2>
        <p>Este é o começo do canal <strong>#${escapeHtml(ch ? ch.name : "canal")}</strong>.</p>
      </div>
    `;

  let html = `
    ${welcomeHtml}
    ${
      state.messages.length >= 60
        ? `<div class="load-older-wrap"><button type="button" class="btn-ghost btn-sm" id="load-older-btn">Carregar mensagens mais antigas</button></div>`
        : ""
    }
  `;

  let prevAuthor = null;
  let prevTime = 0;
  let prevDayKey = "";

  for (const m of state.messages) {
    const authorId = m.author_id || m.sender_id;
    const dObj = new Date(m.created_at);
    const msgTime = dObj.getTime();
    const dayKey = `${dObj.getFullYear()}-${dObj.getMonth()}-${dObj.getDate()}`;
    if (dayKey !== prevDayKey) {
      html += `<div class="date-divider"><span>${escapeHtml(formatDateDivider(m.created_at))}</span></div>`;
      prevDayKey = dayKey;
      prevAuthor = null;
    }
    const compact = !m.reply_to && prevAuthor === authorId && msgTime - prevTime < 5 * 60 * 1000;
    prevAuthor = authorId;
    prevTime = msgTime;
    html += buildMessageHtml(m, { isDm, isSrvOwner, compact });
  }

  box.innerHTML = html;
  bindMessageContainerEvents(box, isDm);

  $("load-older-btn")?.addEventListener("click", async () => {
    const oldest = state.messages[0]?.created_at;
    if (!oldest) return;
    const btn = $("load-older-btn");
    btn.disabled = true;
    btn.textContent = "Carregando...";
    try {
      const older = isDm
        ? await api.getDmMessages(state.activeDmUserId, oldest)
        : await api.getChannelMessages(state.activeChannelId, oldest);
      if (older.length === 0) {
        btn.parentElement?.remove();
        showToast("Você chegou ao início do histórico.", "info");
        return;
      }
      const existingIds = new Set(state.messages.map((m) => m.id));
      const uniqueOlder = older.filter((m) => !existingIds.has(m.id));
      state.messages = [...uniqueOlder, ...state.messages];
      const cacheKey = isDm ? `dm:${state.activeDmUserId}` : `ch:${state.activeChannelId}`;
      state.messageCache.set(cacheKey, state.messages);
      renderChatMessages(false);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Carregar mensagens mais antigas";
      showToast(err.message, "error");
    }
  });

  if (scrollBottom) {
    if (wasNearBottom || prevScrollTop === 0) {
      box.scrollTop = box.scrollHeight;
      $("jump-present-btn")?.classList.add("hidden");
    } else {
      box.scrollTop = prevScrollTop;
      $("jump-present-btn")?.classList.remove("hidden");
    }
  } else {
    box.scrollTop = prevScrollTop;
  }
}

function openQuickReactModal(msgId) {
  openModal(`
    <h2 class="modal-title">Escolher Reação</h2>
    <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:12px">
      ${EMOJIS.map((em) => `<button type="button" class="btn-ghost" style="font-size:22px;padding:8px" data-pick-react="${em}">${em}</button>`).join("")}
    </div>
  `);
  $("modal-box").querySelectorAll("[data-pick-react]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const emoji = btn.dataset.pickReact;
      closeModal();
      await api.toggleReaction(msgId, emoji);
    });
  });
}

function openEditMessageModal(msgId) {
  const m = state.messages.find((x) => x.id === msgId);
  if (!m) return;
  openModal(`
    <h2 class="modal-title">Editar Mensagem</h2>
    <form id="edit-msg-form">
      <div class="form-group">
        <label>MENSAGEM</label>
        <input type="text" id="edit-msg-input" value="${escapeHtml(m.content)}" required />
      </div>
      <div class="modal-actions">
        <button type="button" class="btn-ghost" id="cancel-edit-btn">Cancelar</button>
        <button type="submit" class="btn-blurple">Salvar</button>
      </div>
    </form>
  `);
  $("cancel-edit-btn").addEventListener("click", closeModal);
  $("edit-msg-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = $("edit-msg-input").value.trim();
    if (!content) return;
    closeModal();
    if (state.viewMode === "home") await api.editDmMessage(state.activeDmUserId, msgId, content);
    else await api.editChannelMessage(state.activeChannelId, msgId, content);
  });
}

function renderTypingIndicator() {
  const el = $("typing-indicator");
  if (!el) return;
  const names = Array.from(state.typingUsers.values()).map((v) => v.name);
  if (names.length === 0) el.textContent = "";
  else if (names.length === 1) el.textContent = `${names[0]} está digitando...`;
  else el.textContent = `${names.join(", ")} estão digitando...`;
}

// ---------- Voice & Screen Share (delegated to ui_voice.js) ----------

// ---------- Modals (Servers, Channels, Settings) ----------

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

async function openPinnedMessagesModal() {
  if (!state.activeChannelId) return;
  const pins = await api.getPinnedMessages(state.activeChannelId);
  openModal(`
    <h2 class="modal-title icon-inline">${icons.pin} <span>Mensagens Fixadas</span></h2>
    <p class="modal-sub">Mensagens fixadas nunca são apagadas na limpeza automática.</p>
    <div style="max-height:55vh;overflow-y:auto;display:flex;flex-direction:column;gap:10px">
      ${
        pins.length === 0
          ? `<p style="color:var(--text-muted)">Nenhuma mensagem fixada neste canal.</p>`
          : pins
              .map(
                (p) => `
          <div style="background:var(--bg-secondary);padding:10px 12px;border-radius:6px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <strong>${escapeHtml(p.display_name)}</strong>
              <button type="button" class="btn-ghost btn-sm" data-unpin-id="${p.id}">Desafixar</button>
            </div>
            <div style="font-size:14px">${formatMessageText(p.content || "[anexo]")}</div>
          </div>
        `
              )
              .join("")
      }
    </div>
    <div class="modal-actions">
      <button type="button" class="btn-ghost" id="close-pins-btn">Fechar</button>
    </div>
  `);
  $("close-pins-btn").addEventListener("click", closeModal);
  $("modal-box").querySelectorAll("[data-unpin-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.togglePinMessage(state.activeChannelId, btn.dataset.unpinId);
      openPinnedMessagesModal();
    });
  });
}

// (Settings & Profile Popover moved to ui_settings.js)

function closeContextMenu() {
  $("context-menu")?.classList.add("hidden");
}

document.addEventListener("click", (e) => {
  const cm = $("context-menu");
  if (cm && !cm.classList.contains("hidden") && !cm.contains(e.target)) {
    cm.classList.add("hidden");
  }
});

function openServerDropdown(srv, rect) {
  const menu = $("context-menu");
  if (!menu) return;
  const isOwner = srv.owner_id === state.user.id;
  menu.innerHTML = `
    <button type="button" class="dropdown-item" id="dd-invite"><span>Convidar Pessoas</span>${icons.link}</button>
    <button type="button" class="dropdown-item" id="dd-settings"><span>Configurações do Servidor</span>${icons.settings}</button>
    <div class="profile-pop-divider"></div>
    <button type="button" class="dropdown-item" id="dd-new-text"><span>Criar Canal de Texto</span><span>#</span></button>
    <button type="button" class="dropdown-item" id="dd-new-voice"><span>Criar Canal de Voz</span>${icons.speaker}</button>
    ${!isOwner ? `<div class="profile-pop-divider"></div><button type="button" class="dropdown-item danger" id="dd-leave-srv"><span>Sair do Servidor</span>${icons.close}</button>` : ""}
  `;
  menu.style.left = `${Math.max(8, rect.left + 8)}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  menu.classList.remove("hidden");

  $("dd-leave-srv")?.addEventListener("click", async () => {
    closeContextMenu();
    try {
      await api.leaveServer(srv.id);
      state.servers = await api.getServers();
      state.viewMode = "home";
      state.activeServerId = null;
      state.activeChannelId = null;
      saveNavState();
      hideBootLoader();
  renderAll();
      showToast(`Você saiu de ${srv.name}.`, "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("dd-invite").onclick = () => {
    closeContextMenu();
    const invUrl = `${location.origin}/?invite=${srv.invite_code}`;
    navigator.clipboard?.writeText(invUrl);
    showToast(`Link copiado: ${invUrl}`, "success");
  };
  $("dd-settings").onclick = () => {
    closeContextMenu();
    openServerSettingsModal(srv);
  };
  $("dd-new-text").onclick = () => {
    closeContextMenu();
    openCreateChannelModal("text");
  };
  $("dd-new-voice").onclick = () => {
    closeContextMenu();
    openCreateChannelModal("voice");
  };
}

function openMessageContextMenu(m, x, y) {
  const menu = $("context-menu");
  if (!menu) return;
  const isDm = state.viewMode === "home";
  const authorId = m.author_id || m.sender_id;
  const isMine = authorId === state.user.id;
  const srv = !isDm ? state.servers.find((s) => s.id === state.activeServerId) : null;
  const canDelete = isMine || (!isDm && srv && srv.owner_id === state.user.id);

  menu.innerHTML = `
    <button type="button" class="dropdown-item" id="cm-reply"><span>Responder</span>${icons.reply}</button>
    <button type="button" class="dropdown-item" id="cm-react"><span>Reagir</span>${icons.smile}</button>
    ${!isDm ? `<button type="button" class="dropdown-item" id="cm-pin"><span>${m.is_pinned ? "Desafixar" : "Fixar Mensagem"}</span>${icons.pin}</button>` : ""}
    ${m.content ? `<button type="button" class="dropdown-item" id="cm-copy"><span>Copiar Texto</span>${icons.link}</button>` : ""}
    ${isMine ? `<button type="button" class="dropdown-item" id="cm-edit"><span>Editar Mensagem</span>${icons.edit}</button>` : ""}
    ${canDelete ? `<div class="profile-pop-divider"></div><button type="button" class="dropdown-item danger" id="cm-del"><span>Apagar Mensagem</span>${icons.trash}</button>` : ""}
  `;

  const left = Math.min(x, window.innerWidth - 225);
  const top = Math.min(y, window.innerHeight - 250);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
  menu.classList.remove("hidden");

  $("cm-reply").onclick = () => {
    closeContextMenu();
    state.replyTo = { id: m.id, display_name: m.display_name, content: m.content };
    renderReplyBanner();
    $("chat-input")?.focus();
  };
  $("cm-react").onclick = () => {
    closeContextMenu();
    openQuickReactModal(m.id);
  };
  $("cm-pin")?.addEventListener("click", async () => {
    closeContextMenu();
    const res = await api.togglePinMessage(state.activeChannelId, m.id);
    showToast(res.is_pinned ? "Mensagem fixada!" : "Mensagem desafixada.", "info");
  });
  $("cm-copy")?.addEventListener("click", () => {
    closeContextMenu();
    navigator.clipboard?.writeText(m.content || "");
    showToast("Texto copiado!", "success");
  });
  $("cm-edit")?.addEventListener("click", () => {
    closeContextMenu();
    openEditMessageModal(m.id);
  });
  $("cm-del")?.addEventListener("click", async () => {
    closeContextMenu();
    if (isDm) await api.deleteDmMessage(state.activeDmUserId, m.id);
    else await api.deleteChannelMessage(state.activeChannelId, m.id);
  });
}

async function openMentionsModal() {
  openModal(
    `
    <h2 class="modal-title">@ Menções Recentes</h2>
    <div id="mentions-inbox-list" style="margin-top:12px;max-height:55vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px">
      <p style="color:var(--text-muted);font-size:13px">Carregando menções...</p>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn-ghost" id="close-mentions-btn">Fechar</button>
    </div>
  `,
    true
  );
  $("close-mentions-btn").onclick = closeModal;
  try {
    const items = await api.getMentions();
    const list = $("mentions-inbox-list");
    if (!list) return;
    if (!items.length) {
      list.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Nenhuma menção recente encontrada.</p>`;
      return;
    }
    list.innerHTML = items
      .map(
        (m) => `
      <div style="background:var(--bg-secondary);padding:10px 12px;border-radius:6px;cursor:pointer" data-jump-srv="${m.server_id}" data-jump-ch="${m.channel_id}">
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-bottom:4px">
          <span><strong>${escapeHtml(m.server_name)}</strong> • #${escapeHtml(m.channel_name)}</span>
          <span>${formatDateDivider(m.created_at)} ${formatTime(m.created_at)}</span>
        </div>
        <div style="font-size:13px"><strong>${escapeHtml(m.author_name)}:</strong> ${formatMessageText(m.content || "")}</div>
      </div>
    `
      )
      .join("");
    list.querySelectorAll("[data-jump-ch]").forEach((el) => {
      el.onclick = async () => {
        closeModal();
        state.viewMode = "server";
        state.activeServerId = el.dataset.jumpSrv;
        await selectTextChannel(el.dataset.jumpCh);
      };
    });
  } catch (err) {
    const list = $("mentions-inbox-list");
    if (list) list.innerHTML = `<p style="color:var(--red);font-size:13px">${escapeHtml(err.message)}</p>`;
  }
}

function openSearchModal() {
  const isDm = state.viewMode === "home";
  if (isDm && !state.activeDmUserId) return;
  if (!isDm && !state.activeChannelId) return;

  openModal(
    `
    <h2 class="modal-title icon-inline">${icons.search} <span>Buscar Mensagens</span></h2>
    <form id="search-msgs-form" style="display:flex;gap:8px;margin-top:12px">
      <input type="text" id="search-msgs-input" placeholder="Digite palavras-chave..." required style="flex:1;background:var(--bg-tertiary);border:none;border-radius:4px;padding:10px 12px;color:var(--text-primary);font-size:15px;outline:none" />
      <button type="submit" class="btn-blurple btn-sm">Buscar</button>
    </form>
    <div id="search-results-box" style="margin-top:14px;max-height:50vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px">
      <p style="color:var(--text-muted);font-size:13px">Digite algo para pesquisar nesta conversa.</p>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn-ghost" id="close-search-btn">Fechar</button>
    </div>
  `,
    true
  );

  $("close-search-btn").onclick = closeModal;
  $("search-msgs-input").focus();

  $("search-msgs-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("search-msgs-input").value.trim();
    if (!q) return;
    const box = $("search-results-box");
    box.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Buscando...</p>`;
    try {
      const results = isDm
        ? await api.searchDmMessages(state.activeDmUserId, q)
        : await api.searchChannelMessages(state.activeChannelId, q);
      if (results.length === 0) {
        box.innerHTML = `<p style="color:var(--text-muted);font-size:13px">Nenhuma mensagem encontrada para "${escapeHtml(q)}".</p>`;
        return;
      }
      box.innerHTML = results
        .map(
          (m) => `
          <div style="background:var(--bg-secondary);padding:10px 12px;border-radius:6px">
            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
              <strong>${escapeHtml(m.display_name)}</strong>
              <span style="color:var(--text-muted)">${formatDateDivider(m.created_at)} ${formatTime(m.created_at)}</span>
            </div>
            <div style="font-size:14px">${formatMessageText(m.content || "")}</div>
          </div>
        `
        )
        .join("");
    } catch (err) {
      box.innerHTML = `<p style="color:var(--red);font-size:13px">${escapeHtml(err.message)}</p>`;
    }
  });
}

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    const inChat =
      (state.viewMode === "server" && state.activeChannelId) ||
      (state.viewMode === "home" && state.activeDmUserId);
    if (inChat && $("fullscreen-settings")?.classList.contains("hidden")) {
      e.preventDefault();
      openSearchModal();
    }
  }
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

ui.renderAll = renderAll;
ui.renderServerRail = renderServerRail;
ui.renderSidebar = renderSidebar;
ui.renderUserPanel = renderUserPanel;
ui.renderMembersSidebar = renderMembersSidebar;
ui.renderChatMessages = renderChatMessages;
ui.renderVoiceStage = renderVoiceStage;
ui.openCreateChannelModal = openCreateChannelModal;
ui.bootstrap = bootstrap;

bindVoiceControls();
bindSettingsControls();
bootstrap();

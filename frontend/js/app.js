import { api, getToken, setToken } from "./api.js";
import { icons } from "./icons.js";
import { RtcManager, SCREEN_QUALITY_PRESETS } from "./rtc.js";
import { sounds } from "./sounds.js";

const EMOJIS = [
  "😀", "😂", "🥹", "😍", "😎", "🤔", "😭", "😡",
  "👍", "👎", "👏", "🙌", "🔥", "❤️", "💯", "🎉",
  "🎮", "🎧", "🚀", "💀", "👀", "✅", "❌", "⚡",
];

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
  messageCache: new Map(),
  replyTo: null, // { id, display_name, content }
  unreadChannels: {},
  unreadDms: {},
  showMembers: true,
  muted: false,
  deafened: false,
  pttEnabled: localStorage.getItem("sherex_ptt") === "1",
  pttKey: localStorage.getItem("sherex_ptt_key") || "Space",
  soundsEnabled: localStorage.getItem("sherex_sounds") !== "0",
  compactChat: localStorage.getItem("sherex_compact") === "1",
  liveQuality: localStorage.getItem("sherex_live_quality") || "720p30",
  voiceChannelId: null,
  dmVoiceParticipants: [],
  voiceStageMinimized: false,
  typingUsers: new Map(),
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

rtc.setPushToTalk(state.pttEnabled);
rtc.screenQuality = state.liveQuality;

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
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0] || "")
      .join("")
      .toUpperCase() || "?"
  );
}

function safeUploadPath(url) {
  if (!url || typeof url !== "string") return "";
  if (url.startsWith("/uploads/") || url.startsWith("https://res.cloudinary.com/")) return url;
  return "";
}

function isMentioningMe(text = "") {
  if (!state.user || !text) return false;
  const lower = text.toLowerCase();
  return lower.includes(`@${state.user.username.toLowerCase()}`) || lower.includes("@everyone");
}

function formatMessageText(text = "") {
  let out = escapeHtml(text);
  const codeTokens = [];

  // Extract fenced code blocks & inline code before markdown/link parsing
  out = out.replace(/```(?:\w+\n)?([\s\S]*?)```/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<pre class="md-codeblock"><code>${code.trim()}</code></pre>`);
    return `\u0000CODE${idx}\u0000`;
  });
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-inline-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links & mentions
  const myHandle = state.user ? state.user.username.toLowerCase() : "";
  out = out.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    return `<a class="chat-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });
  out = out.replace(/(^|\s)(@[a-zA-Z0-9_.-]+)/g, (_, lead, tag) => {
    const clean = tag.slice(1).toLowerCase();
    const isMe = clean === "everyone" || (myHandle && clean === myHandle);
    return `${lead}<span class="mention ${isMe ? "me" : ""}">${tag}</span>`;
  });

  // Bold, italic, strikethrough, blockquotes
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  out = out.replace(/^&gt; (.+)$/gm, '<blockquote class="md-quote">$1</blockquote>');

  // Restore code tokens
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || "");
  return out;
}

function saveNavState() {
  localStorage.setItem(
    "sherex_nav",
    JSON.stringify({
      viewMode: state.viewMode,
      activeServerId: state.activeServerId,
      activeChannelId: state.activeChannelId,
      activeDmUserId: state.activeDmUserId,
    })
  );
}

function dmChannelIdFor(userA, userB) {
  return `dm:${[userA, userB].sort().join(":")}`;
}

function avatarInner(u) {
  const src = safeUploadPath(u?.avatar_url);
  if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(u.display_name || "")}" />`;
  return escapeHtml(initials(u?.display_name || "?"));
}

function serverIconInner(srv) {
  const src = safeUploadPath(srv?.icon_url);
  if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(srv.name)}" />`;
  return escapeHtml(initials(srv?.name || "?"));
}

function formatDateDivider(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (sameDay(d, now)) return "Hoje";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Ontem";
  return d.toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" });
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

function openModal(html, wide = false) {
  closeMobileDrawers();
  $("modal-box").classList.toggle("wide", Boolean(wide));
  $("modal-box").innerHTML = html;
  $("modal-overlay").classList.remove("hidden");
}

function isMobileViewport() {
  return window.innerWidth <= 768;
}

function openLeftDrawer() {
  $("left-drawer")?.classList.add("open");
  $("members-sidebar")?.classList.remove("mobile-open");
  $("mobile-backdrop")?.classList.remove("hidden");
}

function openMembersDrawer() {
  $("members-sidebar")?.classList.add("mobile-open");
  $("left-drawer")?.classList.remove("open");
  $("mobile-backdrop")?.classList.remove("hidden");
}

function closeMobileDrawers() {
  $("left-drawer")?.classList.remove("open");
  $("members-sidebar")?.classList.remove("mobile-open");
  $("mobile-backdrop")?.classList.add("hidden");
}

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

function closeModal() {
  $("modal-overlay").classList.add("hidden");
  $("modal-box").classList.remove("wide");
  $("modal-box").innerHTML = "";
}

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

function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

let _wsHeartbeatTimer = null;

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
    if (_wsHeartbeatTimer) clearInterval(_wsHeartbeatTimer);
    _wsHeartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 20000);
  };

  ws.onmessage = async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "pong") return;
    await handleWsEvent(data);
  };

  ws.onclose = () => {
    if (_wsHeartbeatTimer) {
      clearInterval(_wsHeartbeatTimer);
      _wsHeartbeatTimer = null;
    }
    if (state.ws === ws) state.ws = null;
    if (getToken() && state.user) {
      setTimeout(connectWebSocket, 1500);
    }
  };
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && getToken() && state.user) {
    connectWebSocket();
  }
});

window.addEventListener("online", () => {
  if (getToken() && state.user) connectWebSocket();
});

function upsertIncomingMessage(msg) {
  if (state.messages.some((m) => m.id === msg.id)) return;
  const senderId = msg.author_id || msg.sender_id;
  const tempIdx = state.messages.findIndex(
    (m) =>
      String(m.id).startsWith("temp-") &&
      (m.author_id || m.sender_id) === senderId &&
      m.content === msg.content
  );
  if (tempIdx !== -1) {
    state.messages[tempIdx] = msg;
    renderChatMessages(false);
  } else {
    state.messages.push(msg);
    renderChatMessages(true);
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
      if (
        state.viewMode === "server" &&
        !state.servers.some((s) => s.id === state.activeServerId)
      ) {
        state.viewMode = "home";
        state.activeServerId = null;
        state.activeChannelId = null;
        saveNavState();
      }
      renderAll();
      break;
    }

    case "channel_message": {
      const msg = data.message;
      const cacheKey = `ch:${msg.channel_id}`;
      if (state.messageCache.has(cacheKey)) {
        const cached = state.messageCache.get(cacheKey);
        if (!cached.some((m) => m.id === msg.id)) cached.push(msg);
      }
      if (state.viewMode === "server" && state.activeChannelId === msg.channel_id) {
        upsertIncomingMessage(msg);
      } else if (msg.author_id !== state.user.id) {
        state.unreadChannels[msg.channel_id] = (state.unreadChannels[msg.channel_id] || 0) + 1;
        if (state.soundsEnabled) sounds.message();
        if (isMentioningMe(msg.content)) {
          showToast(`${msg.display_name} mencionou você!`, "info");
        }
        renderSidebar();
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
      if (state.messageCache.has(cacheKey)) {
        const cached = state.messageCache.get(cacheKey);
        if (!cached.some((m) => m.id === msg.id)) cached.push(msg);
      }
      if (state.viewMode === "home" && state.activeDmUserId === peerId) {
        upsertIncomingMessage(msg);
      } else if (msg.sender_id !== state.user.id) {
        state.unreadDms[peerId] = (state.unreadDms[peerId] || 0) + 1;
        if (state.soundsEnabled) sounds.message();
        showToast(`Nova mensagem de ${msg.display_name}`);
        renderSidebar();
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

function showLanding() {
  $("landing-screen")?.classList.remove("hidden");
  $("auth-screen")?.classList.add("hidden");
  $("app-shell")?.classList.add("hidden");
  const hasToken = Boolean(getToken());
  if ($("landing-login-btn")) {
    $("landing-login-btn").textContent = hasToken ? "Abrir Sherex" : "Entrar";
  }
}

function showAuth(registerMode = false) {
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
    state.user = await api.me();
    await enterApp();
  } catch (err) {
    if (err && err.status === 401) {
      setToken("");
      showAuth(false);
    } else {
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

  const [servers, friendsData] = await Promise.all([api.getServers(), api.getFriends()]);
  state.servers = servers;
  state.friendsData = friendsData;

  if (state.viewMode === "server" && state.activeChannelId) {
    try {
      state.messages = await api.getChannelMessages(state.activeChannelId);
    } catch {
      state.viewMode = "home";
      state.activeServerId = null;
      state.activeChannelId = null;
    }
  } else if (state.viewMode === "home" && state.activeDmUserId) {
    try {
      state.messages = await api.getDmMessages(state.activeDmUserId);
    } catch {
      state.activeDmUserId = null;
    }
  }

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
    renderAll();
    openLeftDrawer();
  };
  $("mnav-friends").onclick = () => {
    state.viewMode = "home";
    state.activeDmUserId = null;
    closeMobileDrawers();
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
    const item = document.createElement("div");
    item.className = `rail-item ${state.viewMode === "server" && state.activeServerId === srv.id ? "active" : ""}`;
    item.dataset.tooltip = srv.name;
    item.innerHTML = `
      <div class="rail-pill"></div>
      <button type="button" class="server-icon" style="background:${escapeHtml(srv.icon_color)}">
        ${serverIconInner(srv)}
      </button>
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

  let html = `
    <div class="channel-category">
      <span>CANAIS DE TEXTO</span>
      <button type="button" data-create-ch="text" title="Criar canal de texto">+</button>
    </div>
  `;
  for (const ch of textChannels) {
    const active = state.activeChannelId === ch.id ? "active" : "";
    const unread = state.unreadChannels[ch.id] || 0;
    html += `
      <div class="channel-item ${active}" data-text-ch="${ch.id}">
        <span class="channel-hash">#</span>
        <span>${escapeHtml(ch.name)}</span>
        ${unread ? `<span class="unread-badge">${unread}</span>` : ""}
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
        <span class="channel-hash icon-inline">${icons.speaker}</span>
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
  $("my-status-dot").className = `status-dot ${state.user.effective_status || state.user.status}`;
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

function findChannelById(channelId) {
  for (const srv of state.servers) {
    const ch = srv.channels.find((c) => c.id === channelId);
    if (ch) return ch;
  }
  return null;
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
          <span style="color:var(--text-muted)">@</span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(friend ? friend.display_name : "DM")}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <button type="button" class="btn-ghost btn-sm icon-inline" id="open-search-btn" title="Buscar (Ctrl+F)">${icons.search} <span class="btn-label-desktop">Buscar</span></button>
          <button type="button" class="btn-blurple btn-sm icon-inline" id="dm-private-call-btn">${icons.phone} <span>Ligar</span></button>
        </div>
      `;
      $("mobile-menu-btn")?.addEventListener("click", openLeftDrawer);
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
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
      <button type="button" class="btn-ghost btn-sm icon-inline" id="open-search-btn" title="Buscar (Ctrl+F)">${icons.search} <span class="btn-label-desktop">Buscar</span></button>
      <button type="button" class="btn-ghost btn-sm icon-inline" id="open-pins-btn" title="Mensagens Fixadas">${icons.pin} <span class="btn-label-desktop">Fixadas</span></button>
      <button type="button" class="btn-ghost btn-sm icon-inline" id="copy-invite-header-btn" title="Copiar link de convite">${icons.link} <span class="btn-label-desktop">Convite: <strong>${escapeHtml(srv?.invite_code || "")}</strong></span></button>
      <button type="button" class="icon-btn" id="toggle-members-btn" title="Lista de Membros">${icons.members}</button>
    </div>
  `;
  $("mobile-menu-btn")?.addEventListener("click", openLeftDrawer);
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

  sidebar.innerHTML = `
    <div class="member-group-title">ONLINE — ${online.length}</div>
    ${online.map((m) => renderRow(m, false)).join("")}
    <div class="member-group-title">OFFLINE — ${offline.length}</div>
    ${offline.map((m) => renderRow(m, true)).join("")}
  `;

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

  openModal(`
    <div style="margin:-24px -24px 0">
      <div class="profile-pop-banner" style="background:${escapeHtml(userObj.avatar_color || "#5865F2")};height:76px;border-radius:8px 8px 0 0"></div>
      <div class="profile-pop-avatar-wrap" style="width:82px;height:82px;margin:-41px 0 10px 20px">
        <div class="avatar" style="background:${escapeHtml(userObj.avatar_color || "#5865F2")};font-size:28px">${avatarInner(userObj)}</div>
        <span class="status-dot ${st}" style="width:18px;height:18px"></span>
      </div>
    </div>
    <div style="padding:4px 0 6px">
      <div style="font-size:20px;font-weight:700;color:${userObj.role_color ? escapeHtml(userObj.role_color) : "var(--text-primary)"}">
        ${escapeHtml(userObj.display_name)}${userObj.role_name ? `<span class="role-badge">${escapeHtml(userObj.role_name)}</span>` : ""}
      </div>
      <div style="font-size:13px;color:var(--text-muted);margin-bottom:10px">@${escapeHtml(userObj.username)} • ${statusLabels[st] || "Offline"}</div>
      ${userObj.custom_status ? `<div style="background:var(--bg-tertiary);padding:8px 10px;border-radius:6px;font-size:13px;margin-bottom:12px">${escapeHtml(userObj.custom_status)}</div>` : ""}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        ${
          isMe
            ? `<button type="button" class="btn-blurple btn-sm" id="card-edit-me-btn">Editar Perfil</button>`
            : isFriend
            ? `<button type="button" class="btn-blurple btn-sm icon-inline" id="card-dm-btn">${icons.chat} <span>Enviar Mensagem</span></button>
               <button type="button" class="btn-green btn-sm icon-inline" id="card-call-btn">${icons.phone} <span>Ligar</span></button>`
            : `<button type="button" class="btn-green btn-sm" id="card-add-friend-btn">Adicionar Amigo</button>`
        }
        <button type="button" class="btn-ghost btn-sm" id="card-close-btn">Fechar</button>
      </div>
    </div>
  `);

  $("card-close-btn")?.addEventListener("click", closeModal);
  $("card-edit-me-btn")?.addEventListener("click", () => {
    closeModal();
    openSettingsModal("profile");
  });
  $("card-dm-btn")?.addEventListener("click", () => {
    closeModal();
    openDm(userObj.id);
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
  const placeholder = isDm ? "Conversar na DM..." : "Conversar no canal...";

  container.innerHTML = `
    <div class="chat-messages" id="chat-messages"></div>
    <div class="typing-indicator" id="typing-indicator"></div>
    <div class="chat-input-wrap chat-input-container">
      <button type="button" id="jump-present-btn" class="jump-present-btn hidden">Novas mensagens abaixo ↓</button>
      <div id="reply-banner" class="reply-banner hidden"></div>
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
  input.addEventListener("keydown", (e) => {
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
      state.messageCache.set(cacheKey, state.messages);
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

  let html = `
    <div class="chat-welcome">
      <h2>Bem-vindo ao início da conversa!</h2>
      <p>Envie mensagens, imagens, reações ou entre em uma chamada de voz com seus amigos.</p>
    </div>
  `;

  let prevAuthor = null;
  let prevTime = 0;
  let prevDayKey = "";

  for (const m of state.messages) {
    const authorId = m.author_id || m.sender_id;
    const isMine = authorId === state.user.id;
    const canDelete = isMine || (!isDm && isSrvOwner);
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

    if (compact) {
      html += `
        <div class="msg-group compact ${mentionedClass}">
          ${actionsHtml}
          <div class="msg-content-wrap">
            ${renderedContent ? `<div class="msg-text">${renderedContent}${editedTag}${pinTag}</div>` : ""}
            ${attachmentHtml}
            ${reactionsHtml}
          </div>
        </div>
      `;
    } else {
      html += `
        <div class="msg-group ${mentionedClass}">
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
            ${attachmentHtml}
            ${reactionsHtml}
          </div>
        </div>
      `;
    }
  }

  box.innerHTML = html;

  box.querySelectorAll("[data-profile-uid]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const uid = el.dataset.profileUid;
      const srv = state.servers.find((s) => s.id === state.activeServerId);
      const member = srv?.members.find((x) => x.id === uid) || state.friendsData.friends.find((x) => x.id === uid);
      const msgUser = state.messages.find((x) => (x.author_id || x.sender_id) === uid);
      openUserProfileCard(member || (msgUser ? { id: uid, ...msgUser } : null));
    });
  });

  box.querySelectorAll(".msg-group").forEach((grp) => {
    grp.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const replyBtn = grp.querySelector("[data-reply-msg]");
      const msgId = replyBtn ? replyBtn.dataset.replyMsg : null;
      const m = msgId ? state.messages.find((x) => x.id === msgId) : null;
      if (m) openMessageContextMenu(m, e.clientX, e.clientY);
    });
    grp.addEventListener("click", (e) => {
      if (e.target.closest("button, a")) return;
      const wasSelected = grp.classList.contains("selected");
      box.querySelectorAll(".msg-group.selected").forEach((x) => x.classList.remove("selected"));
      if (!wasSelected) grp.classList.add("selected");
    });
  });

  box.querySelectorAll("[data-reply-msg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = state.messages.find((x) => x.id === btn.dataset.replyMsg);
      if (m) {
        state.replyTo = { id: m.id, display_name: m.display_name, content: m.content };
        renderReplyBanner();
        $("chat-input")?.focus();
      }
    });
  });

  box.querySelectorAll("[data-quick-react]").forEach((btn) => {
    btn.addEventListener("click", () => openQuickReactModal(btn.dataset.quickReact));
  });

  box.querySelectorAll("[data-react-msg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.toggleReaction(btn.dataset.reactMsg, btn.dataset.reactEmoji);
    });
  });

  box.querySelectorAll("[data-edit-msg]").forEach((btn) => {
    btn.addEventListener("click", () => openEditMessageModal(btn.dataset.editMsg));
  });

  box.querySelectorAll("[data-pin-msg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const res = await api.togglePinMessage(state.activeChannelId, btn.dataset.pinMsg);
      showToast(res.is_pinned ? "Mensagem fixada!" : "Mensagem desafixada.", "info");
    });
  });

  box.querySelectorAll("[data-del-msg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.delMsg;
      if (state.viewMode === "home") await api.deleteDmMessage(state.activeDmUserId, id);
      else await api.deleteChannelMessage(state.activeChannelId, id);
    });
  });

  box.querySelectorAll(".msg-attachment img").forEach((img) => {
    img.addEventListener("click", (e) => {
      e.stopPropagation();
      const src = img.getAttribute("src") || "";
      openModal(
        `
        <div class="lightbox-wrap">
          <img src="${escapeHtml(src)}" alt="${escapeHtml(img.alt || "")}" />
          <div style="display:flex;gap:10px">
            <a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer" class="btn-ghost btn-sm" style="text-decoration:none">Abrir original</a>
            <button type="button" class="btn-blurple btn-sm" id="close-lightbox-btn">Fechar</button>
          </div>
        </div>
      `,
        true
      );
      $("close-lightbox-btn")?.addEventListener("click", closeModal);
    });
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

// ---------- Voice & Screen Share ----------

async function joinVoiceChannel(channelId) {
  closeMobileDrawers();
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
  sounds.join();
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
  sounds.leave();
  wsSend({ type: "voice_leave" });
  state.voiceChannelId = null;
  renderUserPanel();
  renderVoiceStage();
  renderSidebar();
}

async function startDmCall(friend) {
  const dmChId = dmChannelIdFor(state.user.id, friend.id);
  wsSend({ type: "dm_call_signal", target_user_id: friend.id, action: "invite" });
  showToast(`Chamando ${friend.display_name}...`, "info");
  await joinVoiceChannel(dmChId);
}

function openIncomingCallModal(fromUser) {
  if (state.soundsEnabled) sounds.ring();
  openModal(`
    <h2 class="modal-title icon-inline">${icons.phone} <span>Chamada Recebida</span></h2>
    <p class="modal-sub"><strong>${escapeHtml(fromUser.display_name)}</strong> (@${escapeHtml(fromUser.username)}) está te ligando!</p>
    <div class="modal-actions">
      <button type="button" class="btn-danger" id="decline-dm-call-btn">Recusar</button>
      <button type="button" class="btn-green" id="accept-dm-call-btn">Aceitar</button>
    </div>
  `);
  $("decline-dm-call-btn").addEventListener("click", () => {
    closeModal();
    wsSend({ type: "dm_call_signal", target_user_id: fromUser.id, action: "decline" });
  });
  $("accept-dm-call-btn").addEventListener("click", async () => {
    closeModal();
    const dmChId = dmChannelIdFor(state.user.id, fromUser.id);
    await joinVoiceChannel(dmChId);
  });
}

function renderVoiceStage() {
  const stage = $("voice-stage");
  if (!state.voiceChannelId || state.voiceStageMinimized) {
    stage.classList.add("hidden");
    return;
  }
  stage.classList.remove("hidden");

  const ch = findChannelById(state.voiceChannelId);
  const titleBase = state.voiceChannelId.startsWith("dm:")
    ? `${icons.phone} Chamada Privada`
    : `${icons.speaker} ${escapeHtml(ch ? ch.name : "Chamada de Voz")}`;
  $("voice-stage-title").innerHTML = `<span class="icon-inline">${titleBase}${state.pttEnabled ? ` • PTT (${escapeHtml(state.pttKey)})` : ""}</span>`;

  let participants = [];
  if (state.voiceChannelId.startsWith("dm:")) {
    participants = state.dmVoiceParticipants || [];
  } else {
    for (const srv of state.servers) {
      if (srv.voice_states && srv.voice_states[state.voiceChannelId]) {
        participants = srv.voice_states[state.voiceChannelId];
        break;
      }
    }
  }

  const grid = $("voice-grid");
  grid.innerHTML = "";

  for (const scr of rtc.getScreenStreams()) {
    const owner = participants.find((p) => p.user_id === scr.userId);
    const tile = document.createElement("div");
    tile.className = `voice-tile ${scr.kind === "camera" ? "" : "screen-tile"}`;
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    video.muted = scr.isLocal;
    video.srcObject = scr.stream;
    tile.appendChild(video);

    const label = document.createElement("div");
    label.className = "voice-tile-name icon-inline";
    label.innerHTML = `${scr.kind === "camera" ? icons.camera : icons.screen} <span>${scr.kind === "camera" ? "Câmera" : "Live"} de ${escapeHtml(owner ? owner.display_name : "Usuário")}</span>`;
    tile.appendChild(label);

    const actions = document.createElement("div");
    actions.className = "voice-tile-actions";
    const fsBtn = document.createElement("button");
    fsBtn.type = "button";
    fsBtn.className = "btn-ghost btn-sm icon-inline";
    fsBtn.innerHTML = `${icons.fullscreen} <span>Tela cheia</span>`;
    fsBtn.onclick = () => {
      if (tile.requestFullscreen) tile.requestFullscreen().catch(() => {});
    };
    actions.appendChild(fsBtn);
    tile.appendChild(actions);

    grid.appendChild(tile);
  }

  for (const p of participants) {
    const tile = document.createElement("div");
    tile.className = `voice-tile ${p.speaking ? "speaking" : ""}`;
    tile.innerHTML = `
      <div class="voice-tile-avatar" style="background:${escapeHtml(p.avatar_color)}">${escapeHtml(initials(p.display_name))}</div>
      <div class="voice-tile-name icon-inline">${escapeHtml(p.display_name)} ${p.muted ? icons.micOff : ""}</div>
    `;

    if (p.user_id !== state.user.id) {
      const vol = rtc.getPeerVolume(p.user_id);
      const volWrap = document.createElement("div");
      volWrap.className = "voice-vol-wrap";
      volWrap.innerHTML = `<span class="icon-inline">${icons.volume}</span><input type="range" min="0" max="200" value="${vol}" title="Volume: ${vol}%" />`;
      const range = volWrap.querySelector("input");
      range.addEventListener("input", (e) => {
        rtc.setPeerVolume(p.user_id, e.target.value);
      });
      tile.appendChild(volWrap);
    }

    grid.appendChild(tile);
  }
}

$("toggle-voice-stage-btn").addEventListener("click", () => {
  state.voiceStageMinimized = true;
  renderVoiceStage();
});

$("voice-disconnect-btn").addEventListener("click", leaveVoiceChannel);

$("voice-camera-btn")?.addEventListener("click", async () => {
  if (!state.voiceChannelId) return;
  try {
    if (rtc.localCameraStream) {
      await rtc.stopCamera(true);
      wsSend({ type: "voice_state", camera_on: false });
    } else {
      await rtc.startCamera();
      wsSend({ type: "voice_state", camera_on: true });
    }
    renderUserPanel();
    renderVoiceStage();
  } catch {
    showToast("Câmera indisponível ou permissão negada.", "error");
  }
});

$("voice-screen-btn").addEventListener("click", async () => {
  if (!state.voiceChannelId) return;
  if (rtc.localScreenStream) {
    await rtc.stopScreenShare(true);
    wsSend({ type: "voice_state", screen_sharing: false });
    renderUserPanel();
    renderVoiceStage();
    return;
  }

  openModal(`
    <h2 class="modal-title">Transmitir Tela</h2>
    <p class="modal-sub">Escolha a resolução e taxa de quadros da sua live.</p>
    <div class="form-group">
      <label>QUALIDADE DA LIVE</label>
      <select id="live-quality-select">
        ${Object.entries(SCREEN_QUALITY_PRESETS)
          .map(
            ([k, v]) =>
              `<option value="${k}" ${rtc.screenQuality === k ? "selected" : ""}>${escapeHtml(v.label)}</option>`
          )
          .join("")}
      </select>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn-ghost" id="cancel-live-btn">Cancelar</button>
      <button type="button" class="btn-blurple" id="start-live-btn">Iniciar Live</button>
    </div>
  `);
  $("cancel-live-btn").addEventListener("click", closeModal);
  $("start-live-btn").addEventListener("click", async () => {
    const preset = $("live-quality-select").value;
    closeModal();
    try {
      await rtc.startScreenShare(preset);
      wsSend({ type: "voice_state", screen_sharing: true });
      renderUserPanel();
      renderVoiceStage();
    } catch {
      showToast("Transmissão de tela cancelada ou não suportada.", "info");
    }
  });
});

$("mic-btn").addEventListener("click", () => {
  state.muted = !state.muted;
  rtc.setMuted(state.muted);
  if (state.muted) sounds.mute();
  else sounds.unmute();
  wsSend({ type: "voice_state", muted: state.muted });
  renderUserPanel();
});

$("deafen-btn").addEventListener("click", () => {
  state.deafened = !state.deafened;
  rtc.setDeafened(state.deafened);
  if (state.deafened) sounds.mute();
  else sounds.unmute();
  wsSend({ type: "voice_state", deafened: state.deafened, muted: state.muted || state.deafened });
  renderUserPanel();
});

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

function openServerSettingsModal(srv) {
  openSettingsModal("server", srv);
}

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

async function openSettingsModal(initialTab = "profile", targetServer = null) {
  let inputs = [];
  let outputs = [];
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    inputs = devs.filter((d) => d.kind === "audioinput");
    outputs = devs.filter((d) => d.kind === "audiooutput");
  } catch {
    // Permission not granted yet
  }

  const srv =
    targetServer ||
    (state.viewMode === "server" ? state.servers.find((s) => s.id === state.activeServerId) : null);
  let activeTab = initialTab === "server" && !srv ? "profile" : initialTab;

  const closeSettingsScreen = () => {
    const fs = $("fullscreen-settings");
    if (fs) {
      fs.classList.add("hidden");
      fs.innerHTML = "";
    }
    window.removeEventListener("keydown", onEscSettings);
  };

  const onEscSettings = (e) => {
    if (e.key === "Escape") closeSettingsScreen();
  };
  window.addEventListener("keydown", onEscSettings);

  const renderSettingsModal = () => {
    const isOwner = srv && srv.owner_id === state.user.id;
    const fs = $("fullscreen-settings");
    closeMobileDrawers();
    closeModal();
    fs.innerHTML = `
      <nav class="fs-settings-sidebar">
        <div class="fs-settings-cat">CONFIGURAÇÕES DE USUÁRIO</div>
        <button type="button" class="settings-tab-btn icon-inline ${activeTab === "profile" ? "active" : ""}" data-stab="profile">${icons.members} <span>Minha Conta</span></button>
        <div class="fs-settings-cat">CONFIGURAÇÕES DO APP</div>
        <button type="button" class="settings-tab-btn icon-inline ${activeTab === "voice" ? "active" : ""}" data-stab="voice">${icons.speaker} <span>Voz e Vídeo</span></button>
        <button type="button" class="settings-tab-btn icon-inline ${activeTab === "chat" ? "active" : ""}" data-stab="chat">${icons.chat} <span>Aparência e Chat</span></button>
        ${
          srv
            ? `<div class="fs-settings-cat">SERVIDOR</div>
               <button type="button" class="settings-tab-btn icon-inline ${activeTab === "server" ? "active" : ""}" data-stab="server">${icons.settings} <span>${escapeHtml(srv.name)}</span></button>`
            : ""
        }
        <div style="margin-top:auto;padding-top:14px;border-top:1px solid var(--divider)">
          <button type="button" class="btn-danger btn-sm btn-full" id="logout-btn">Sair da Conta</button>
        </div>
      </nav>
      <div class="fs-settings-main">
        <div class="fs-settings-content" id="settings-pane"></div>
        <div class="fs-settings-close-col">
          <button type="button" class="fs-esc-btn" id="close-settings-x" title="Fechar (ESC)">
            <span class="fs-esc-circle">${icons.close}</span>
            <span>ESC</span>
          </button>
        </div>
      </div>
    `;
    fs.classList.remove("hidden");

    $("close-settings-x").addEventListener("click", closeSettingsScreen);
    $("logout-btn").addEventListener("click", () => {
      leaveVoiceChannel();
      setToken("");
      state.user = null;
      if (state.ws) state.ws.close();
      closeSettingsScreen();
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

bootstrap();
    });
    fs.querySelectorAll("[data-stab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.stab;
        renderSettingsModal();
      });
    });

    const pane = $("settings-pane");
    if (activeTab === "profile") {
      pane.innerHTML = `
        <form id="tab-profile-form">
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
          <div class="form-group">
            <label>COR DO AVATAR</label>
            <input type="color" id="set-avatar-color" value="${escapeHtml(state.user.avatar_color || "#5865F2")}" style="height:38px;padding:2px" />
          </div>
          <div class="form-group">
            <label>FOTO DE PERFIL (APAGA A ANTIGA AUTOMATICAMENTE)</label>
            <input type="file" id="set-avatar-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
          </div>
          <div class="modal-actions">
            <button type="submit" class="btn-blurple">Salvar Perfil</button>
          </div>
        </form>
      `;
      $("tab-profile-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const body = {
            display_name: $("set-display-name").value.trim(),
            custom_status: $("set-custom-status").value.trim(),
            status: $("set-status").value,
            avatar_color: $("set-avatar-color").value,
          };
          const avatarFile = $("set-avatar-file").files?.[0];
          if (avatarFile) {
            const up = await api.uploadFile(avatarFile);
            body.avatar_url = up.url;
          }
          state.user = await api.updateMe(body);
          renderUserPanel();
          showToast("Perfil atualizado!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    } else if (activeTab === "voice") {
      pane.innerHTML = `
        <form id="tab-voice-form">
          <div class="form-group">
            <label>MICROFONE (ENTRADA)</label>
            <select id="set-audio-in">
              <option value="">Padrão do sistema</option>
              ${inputs.map((d) => `<option value="${escapeHtml(d.deviceId)}" ${rtc.inputDeviceId === d.deviceId ? "selected" : ""}>${escapeHtml(d.label || "Microfone")}</option>`).join("")}
            </select>
          </div>
          <div class="form-group">
            <label>FONE / SAÍDA DE ÁUDIO</label>
            <select id="set-audio-out">
              <option value="">Padrão do sistema</option>
              ${outputs.map((d) => `<option value="${escapeHtml(d.deviceId)}" ${rtc.outputDeviceId === d.deviceId ? "selected" : ""}>${escapeHtml(d.label || "Saída de áudio")}</option>`).join("")}
            </select>
          </div>
          <div class="form-group">
            <label>QUALIDADE PADRÃO DA LIVE</label>
            <select id="set-live-quality">
              ${Object.entries(SCREEN_QUALITY_PRESETS)
                .map(
                  ([k, v]) =>
                    `<option value="${k}" ${state.liveQuality === k ? "selected" : ""}>${escapeHtml(v.label)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="form-group" style="flex-direction:row;align-items:center;gap:8px">
            <input type="checkbox" id="set-ptt" ${state.pttEnabled ? "checked" : ""} />
            <label for="set-ptt" style="margin:0;cursor:pointer">Ativar Push-to-Talk</label>
            <button type="button" id="record-ptt-btn" class="btn-ghost btn-sm" style="margin-left:auto">Tecla: ${escapeHtml(state.pttKey)}</button>
          </div>
          <div class="modal-actions" style="justify-content:space-between">
            <button type="button" id="test-sound-btn" class="btn-ghost btn-sm">Testar Som de Call</button>
            <button type="submit" class="btn-blurple">Salvar Voz e Live</button>
          </div>
        </form>
      `;
      $("test-sound-btn").addEventListener("click", () => sounds.join());
      $("record-ptt-btn").addEventListener("click", () => {
        const btn = $("record-ptt-btn");
        btn.textContent = "Pressione uma tecla...";
        const onKey = (ev) => {
          ev.preventDefault();
          state.pttKey = ev.code;
          localStorage.setItem("sherex_ptt_key", ev.code);
          btn.textContent = `Tecla: ${ev.code}`;
          window.removeEventListener("keydown", onKey);
        };
        window.addEventListener("keydown", onKey, { once: true });
      });
      $("tab-voice-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const ptt = $("set-ptt").checked;
        state.pttEnabled = ptt;
        localStorage.setItem("sherex_ptt", ptt ? "1" : "0");
        rtc.setPushToTalk(ptt);

        state.liveQuality = $("set-live-quality").value;
        localStorage.setItem("sherex_live_quality", state.liveQuality);
        rtc.screenQuality = state.liveQuality;

        await rtc.setInputDevice($("set-audio-in").value);
        await rtc.setOutputDevice($("set-audio-out").value);
        renderVoiceStage();
        showToast("Configurações de voz salvas!", "success");
      });
    } else if (activeTab === "chat") {
      pane.innerHTML = `
        <form id="tab-chat-form">
          <div class="form-group" style="flex-direction:row;align-items:center;gap:8px">
            <input type="checkbox" id="set-compact-chat" ${state.compactChat ? "checked" : ""} />
            <label for="set-compact-chat" style="margin:0;cursor:pointer">Modo compacto de mensagens no chat</label>
          </div>
          <div class="form-group" style="flex-direction:row;align-items:center;gap:8px">
            <input type="checkbox" id="set-sounds-enabled" ${state.soundsEnabled ? "checked" : ""} />
            <label for="set-sounds-enabled" style="margin:0;cursor:pointer">Ativar sons de notificação e call</label>
          </div>
          <div class="form-group" style="flex-direction:row;align-items:center;gap:8px">
            <input type="checkbox" id="set-show-members" ${state.showMembers ? "checked" : ""} />
            <label for="set-show-members" style="margin:0;cursor:pointer">Mostrar barra de membros nos servidores</label>
          </div>
          <div class="modal-actions">
            <button type="submit" class="btn-blurple">Aplicar Preferências</button>
          </div>
        </form>
      `;
      $("tab-chat-form").addEventListener("submit", (e) => {
        e.preventDefault();
        state.compactChat = $("set-compact-chat").checked;
        state.soundsEnabled = $("set-sounds-enabled").checked;
        state.showMembers = $("set-show-members").checked;
        localStorage.setItem("sherex_compact", state.compactChat ? "1" : "0");
        localStorage.setItem("sherex_sounds", state.soundsEnabled ? "1" : "0");
        renderChatMessages(false);
        renderMembersSidebar();
        showToast("Preferências de chat aplicadas!", "success");
      });
    } else if (activeTab === "server" && srv) {
      pane.innerHTML = `
        <p class="modal-sub">Convite: <strong>${escapeHtml(srv.invite_code)}</strong>
          <button type="button" class="btn-ghost btn-sm" id="copy-srv-inv-btn" style="margin-left:8px">Copiar</button>
        </p>
        ${
          isOwner
            ? `
          <form id="srv-edit-form">
            <div class="form-group">
              <label>NOME DO SERVIDOR</label>
              <input type="text" id="srv-edit-name" value="${escapeHtml(srv.name)}" required />
            </div>
            <div class="form-group">
              <label>COR DO ÍCONE</label>
              <input type="color" id="srv-edit-color" value="${escapeHtml(srv.icon_color || "#5865F2")}" style="height:38px;padding:2px" />
            </div>
            <div class="form-group">
              <label>ÍCONE DO SERVIDOR (APAGA O ANTIGO AUTOMATICAMENTE)</label>
              <input type="file" id="srv-icon-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
            </div>
            <button type="submit" class="btn-blurple btn-sm">Salvar Servidor</button>
          </form>
          <div style="margin:16px 0;border-top:1px solid var(--divider)"></div>
          <label style="font-size:11px;font-weight:700;color:var(--text-secondary);display:block;margin-bottom:8px">GERENCIAR CANAIS</label>
          <div id="manage-channels-list">
            ${srv.channels
              .map(
                (c) => `
              <div class="channel-manage-row" data-mch="${c.id}">
                <span class="icon-inline">${c.type === "voice" ? icons.speaker : "#"}</span>
                <input type="text" value="${escapeHtml(c.name)}" />
                <button type="button" class="btn-ghost btn-sm" data-save-ch="${c.id}">Salvar</button>
                <button type="button" class="btn-danger btn-sm" data-del-ch="${c.id}">${icons.close}</button>
              </div>
            `
              )
              .join("")}
          </div>
          <div style="margin:16px 0;border-top:1px solid var(--divider)"></div>
          <label style="font-size:11px;font-weight:700;color:var(--text-secondary);display:block;margin-bottom:8px">CARGOS E CORES DE MEMBROS</label>
          <div id="manage-roles-list">
            ${srv.members
              .map(
                (m) => `
              <div class="channel-manage-row" data-mrole="${m.id}">
                <span style="min-width:85px;font-size:13px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(m.display_name)}</span>
                <input type="text" placeholder="Cargo (ex: VIP)" value="${escapeHtml(m.role_name || "")}" />
                <input type="color" value="${escapeHtml(m.role_color || "#F2F3F5")}" style="width:36px;height:28px;padding:1px" />
                <button type="button" class="btn-ghost btn-sm" data-save-role="${m.id}">Salvar</button>
                ${
                  m.id !== srv.owner_id
                    ? `<button type="button" class="btn-ghost btn-sm" data-transfer-owner="${m.id}" title="Transferir Posse">Dono</button>
                       <button type="button" class="btn-danger btn-sm" data-kick-member="${m.id}" title="Expulsar Membro">Expulsar</button>`
                    : ""
                }
              </div>
            `
              )
              .join("")}
          </div>
        `
            : `<p style="color:var(--text-muted)">Apenas o dono do servidor pode alterar nome, ícone e canais.</p>`
        }
      `;
      $("copy-srv-inv-btn").addEventListener("click", () => {
        const invUrl = `${location.origin}/?invite=${srv.invite_code}`;
        navigator.clipboard?.writeText(invUrl);
        showToast("Link de convite copiado!", "success");
      });
      if (isOwner) {
        $("srv-edit-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          try {
            const body = {
              name: $("srv-edit-name").value.trim(),
              icon_color: $("srv-edit-color").value,
            };
            const file = $("srv-icon-file").files?.[0];
            if (file) {
              const up = await api.uploadFile(file);
              body.icon_url = up.url;
            }
            await api.updateServer(srv.id, body);
            state.servers = await api.getServers();
            renderServerRail();
            renderSidebar();
            showToast("Servidor atualizado!", "success");
          } catch (err) {
            showToast(err.message, "error");
          }
        });
        pane.querySelectorAll("[data-save-ch]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const row = btn.closest("[data-mch]");
            const newName = row.querySelector("input").value.trim();
            if (!newName) return;
            await api.updateChannel(srv.id, btn.dataset.saveCh, newName);
            state.servers = await api.getServers();
            renderSidebar();
            showToast("Canal renomeado!", "success");
          });
        });
        pane.querySelectorAll("[data-del-ch]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            await api.deleteChannel(srv.id, btn.dataset.delCh);
            state.servers = await api.getServers();
            renderSidebar();
            renderSettingsModal();
            showToast("Canal excluído!", "info");
          });
        });
        pane.querySelectorAll("[data-save-role]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const row = btn.closest("[data-mrole]");
            const roleName = row.querySelector('input[type="text"]').value.trim();
            const roleColor = row.querySelector('input[type="color"]').value;
            await api.updateMemberRole(srv.id, btn.dataset.saveRole, {
              role_name: roleName,
              role_color: roleColor,
            });
            state.servers = await api.getServers();
            renderMembersSidebar();
            showToast("Cargo e cor atualizados!", "success");
          });
        });
        pane.querySelectorAll("[data-kick-member]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await api.kickMember(srv.id, btn.dataset.kickMember);
              state.servers = await api.getServers();
              renderMembersSidebar();
              renderSettingsModal();
              showToast("Membro expulso do servidor.", "info");
            } catch (err) {
              showToast(err.message, "error");
            }
          });
        });
        pane.querySelectorAll("[data-transfer-owner]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await api.transferOwnership(srv.id, btn.dataset.transferOwner);
              state.servers = await api.getServers();
              closeSettingsScreen();
              renderAll();
              showToast("Posse transferida!", "success");
            } catch (err) {
              showToast(err.message, "error");
            }
          });
        });
      }
    }
  };

  renderSettingsModal();
}

$("settings-btn").addEventListener("click", () => {
  $("profile-popover")?.classList.add("hidden");
  openSettingsModal("profile");
});

function toggleProfilePopover() {
  const pop = $("profile-popover");
  if (!pop || !state.user) return;
  if (!pop.classList.contains("hidden")) {
    pop.classList.add("hidden");
    return;
  }
  const u = state.user;
  pop.innerHTML = `
    <div class="profile-pop-banner" style="background:${escapeHtml(u.avatar_color || "#5865F2")}"></div>
    <div class="profile-pop-avatar-wrap">
      <div class="avatar" style="background:${escapeHtml(u.avatar_color)}">${avatarInner(u)}</div>
      <span class="status-dot ${u.effective_status || u.status}"></span>
    </div>
    <div class="profile-pop-body">
      <div class="profile-pop-name">${escapeHtml(u.display_name)}</div>
      <div class="profile-pop-handle">@${escapeHtml(u.username)}</div>
      <div class="profile-pop-card">
        <button type="button" class="status-menu-btn" data-quick-status="online"><span class="status-menu-dot online"></span><span>Online</span></button>
        <button type="button" class="status-menu-btn" data-quick-status="idle"><span class="status-menu-dot idle"></span><span>Ausente</span></button>
        <button type="button" class="status-menu-btn" data-quick-status="dnd"><span class="status-menu-dot dnd"></span><span>Não Perturbe</span></button>
        <button type="button" class="status-menu-btn" data-quick-status="invisible"><span class="status-menu-dot invisible"></span><span>Invisível</span></button>
        <div class="profile-pop-divider"></div>
        <button type="button" class="status-menu-btn" id="pop-edit-profile-btn">${icons.edit} <span>Editar Perfil</span></button>
        <button type="button" class="status-menu-btn" id="pop-copy-user-btn">${icons.link} <span>Copiar @usuário</span></button>
      </div>
    </div>
  `;
  pop.classList.remove("hidden");

  pop.querySelectorAll("[data-quick-status]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nextStatus = btn.dataset.quickStatus;
      pop.classList.add("hidden");
      state.user = await api.updateMe({ status: nextStatus });
      renderUserPanel();
    });
  });

  $("pop-edit-profile-btn")?.addEventListener("click", () => {
    pop.classList.add("hidden");
    openSettingsModal("profile");
  });

  $("pop-copy-user-btn")?.addEventListener("click", () => {
    navigator.clipboard?.writeText(u.username);
    pop.classList.add("hidden");
    showToast(`@${u.username} copiado!`, "success");
  });
}

$("user-status-trigger").addEventListener("click", (e) => {
  e.stopPropagation();
  toggleProfilePopover();
});

document.addEventListener("click", (e) => {
  const pop = $("profile-popover");
  if (!pop || pop.classList.contains("hidden")) return;
  if (!pop.contains(e.target) && !$("user-status-trigger").contains(e.target)) {
    pop.classList.add("hidden");
  }
});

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

bootstrap();

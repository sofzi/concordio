/** Shared SPA state, WebRTC instance, and UI utility helpers for Sherex. */
import { RtcManager } from "./rtc.js";

export const EMOJIS = [
  "😀", "😂", "🥹", "😍", "😎", "🤔", "😭", "😡",
  "👍", "👎", "👏", "🙌", "🔥", "❤️", "💯", "🎉",
  "🎮", "🎧", "🚀", "💀", "👀", "✅", "❌", "⚡",
];

export const state = {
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
  loadingMessages: false,
  replyTo: null,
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

/** Callback registry populated by app.js & feature modules to avoid circular imports. */
export const ui = {
  renderAll: () => {},
  renderServerRail: () => {},
  renderSidebar: () => {},
  renderUserPanel: () => {},
  renderMembersSidebar: () => {},
  renderChatMessages: () => {},
  renderVoiceStage: () => {},
  openCreateChannelModal: () => {},
  bootstrap: () => {},
};

export function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

export const rtc = new RtcManager({
  onScreenStreamsChanged: () => {
    ui.renderVoiceStage();
    ui.renderUserPanel();
    if (state.voiceChannelId) {
      wsSend({
        type: "voice_state",
        screen_sharing: Boolean(rtc.localScreenStream),
        camera_on: Boolean(rtc.localCameraStream),
      });
    }
  },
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

export function $(id) {
  return document.getElementById(id);
}

export function escapeHtml(str = "") {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function initials(name = "?") {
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

export function safeUploadPath(url) {
  if (!url || typeof url !== "string") return "";
  if (url.startsWith("/uploads/") || url.startsWith("https://res.cloudinary.com/")) return url;
  return "";
}

export function isMentioningMe(text = "") {
  if (!state.user || !text) return false;
  const lower = text.toLowerCase();
  return lower.includes(`@${state.user.username.toLowerCase()}`) || lower.includes("@everyone");
}

export function formatMessageText(text = "") {
  let out = escapeHtml(text);
  const codeTokens = [];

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

  const myHandle = state.user ? state.user.username.toLowerCase() : "";
  out = out.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
    return `<a class="chat-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });
  out = out.replace(/(^|\s)(@[a-zA-Z0-9_.-]+)/g, (_, lead, tag) => {
    const clean = tag.slice(1).toLowerCase();
    const isMe = clean === "everyone" || (myHandle && clean === myHandle);
    return `${lead}<span class="mention ${isMe ? "me" : ""}">${tag}</span>`;
  });

  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  out = out.replace(/^&gt; (.+)$/gm, '<blockquote class="md-quote">$1</blockquote>');

  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || "");
  return out;
}

export function saveNavState() {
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

export function dmChannelIdFor(userA, userB) {
  return `dm:${[userA, userB].sort().join(":")}`;
}

export function findChannelById(channelId) {
  for (const srv of state.servers) {
    const ch = srv.channels.find((c) => c.id === channelId);
    if (ch) return ch;
  }
  return null;
}

export function avatarInner(u) {
  const src = safeUploadPath(u?.avatar_url);
  if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(u.display_name || "")}" />`;
  return escapeHtml(initials(u?.display_name || "?"));
}

export function serverIconInner(srv) {
  const src = safeUploadPath(srv?.icon_url);
  if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(srv.name)}" />`;
  return escapeHtml(initials(srv?.name || "?"));
}

export function formatDateDivider(iso) {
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

export function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

export function showToast(msg, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

export function isMobileViewport() {
  return window.innerWidth <= 768;
}

export function openLeftDrawer() {
  $("left-drawer")?.classList.add("open");
  $("members-sidebar")?.classList.remove("mobile-open");
  $("mobile-backdrop")?.classList.remove("hidden");
}

export function openMembersDrawer() {
  $("members-sidebar")?.classList.add("mobile-open");
  $("left-drawer")?.classList.remove("open");
  $("mobile-backdrop")?.classList.remove("hidden");
}

export function closeMobileDrawers() {
  $("left-drawer")?.classList.remove("open");
  $("members-sidebar")?.classList.remove("mobile-open");
  $("mobile-backdrop")?.classList.add("hidden");
}

export function openModal(html, wide = false) {
  closeMobileDrawers();
  $("modal-box").classList.toggle("wide", Boolean(wide));
  $("modal-box").innerHTML = html;
  $("modal-overlay").classList.remove("hidden");
}

export function closeModal() {
  $("modal-overlay").classList.add("hidden");
  $("modal-box").classList.remove("wide");
  $("modal-box").innerHTML = "";
}

export function closeFullscreenSettings() {
  const fs = $("fullscreen-settings");
  if (fs) {
    fs.classList.add("hidden");
    fs.innerHTML = "";
  }
}

/** REST API helper for Sherex. */

const TOKEN_KEY = "sherex_token";

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function setToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

export async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const token = getToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, { ...options, headers });
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { detail: text };
    }
  }
  if (!res.ok) {
    const msg = (data && data.detail) || `Erro HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  register: (body) => apiRequest("/api/auth/register", { method: "POST", body: JSON.stringify(body) }),
  login: (body) => apiRequest("/api/auth/login", { method: "POST", body: JSON.stringify(body) }),
  me: () => apiRequest("/api/auth/me"),
  updateMe: (body) => apiRequest("/api/auth/me", { method: "PATCH", body: JSON.stringify(body) }),

  getFriends: () => apiRequest("/api/friends"),
  addFriend: (username) => apiRequest("/api/friends/request", { method: "POST", body: JSON.stringify({ username }) }),
  acceptFriend: (id) => apiRequest(`/api/friends/${id}/accept`, { method: "POST" }),
  removeFriend: (id) => apiRequest(`/api/friends/${id}`, { method: "DELETE" }),

  getDmMessages: (friendId, before = "") =>
    apiRequest(`/api/dms/${friendId}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  searchDmMessages: (friendId, q) =>
    apiRequest(`/api/dms/${friendId}/messages/search?q=${encodeURIComponent(q)}`),
  sendDmMessage: (friendId, body) =>
    apiRequest(`/api/dms/${friendId}/messages`, { method: "POST", body: JSON.stringify(body) }),
  editDmMessage: (friendId, msgId, content) =>
    apiRequest(`/api/dms/${friendId}/messages/${msgId}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteDmMessage: (friendId, msgId) =>
    apiRequest(`/api/dms/${friendId}/messages/${msgId}`, { method: "DELETE" }),

  getServers: () => apiRequest("/api/servers"),
  createServer: (name, icon_color) =>
    apiRequest("/api/servers", { method: "POST", body: JSON.stringify({ name, icon_color }) }),
  updateServer: (serverId, body) =>
    apiRequest(`/api/servers/${serverId}`, { method: "PATCH", body: JSON.stringify(body) }),
  updateMemberRole: (serverId, memberId, body) =>
    apiRequest(`/api/servers/${serverId}/members/${memberId}`, { method: "PATCH", body: JSON.stringify(body) }),
  leaveServer: (serverId) => apiRequest(`/api/servers/${serverId}/leave`, { method: "POST" }),
  kickMember: (serverId, memberId) =>
    apiRequest(`/api/servers/${serverId}/members/${memberId}`, { method: "DELETE" }),
  transferOwnership: (serverId, new_owner_id) =>
    apiRequest(`/api/servers/${serverId}/transfer`, { method: "POST", body: JSON.stringify({ new_owner_id }) }),
  joinServer: (invite_code) =>
    apiRequest("/api/servers/join", { method: "POST", body: JSON.stringify({ invite_code }) }),
  createChannel: (serverId, name, type) =>
    apiRequest(`/api/servers/${serverId}/channels`, { method: "POST", body: JSON.stringify({ name, type }) }),
  updateChannel: (serverId, channelId, name) =>
    apiRequest(`/api/servers/${serverId}/channels/${channelId}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteChannel: (serverId, channelId) =>
    apiRequest(`/api/servers/${serverId}/channels/${channelId}`, { method: "DELETE" }),

  getChannelMessages: (channelId, before = "") =>
    apiRequest(`/api/channels/${channelId}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  searchChannelMessages: (channelId, q) =>
    apiRequest(`/api/channels/${channelId}/messages/search?q=${encodeURIComponent(q)}`),
  getRtcConfig: () => apiRequest("/api/rtc/config"),
  getPinnedMessages: (channelId) => apiRequest(`/api/channels/${channelId}/pins`),
  togglePinMessage: (channelId, msgId) =>
    apiRequest(`/api/channels/${channelId}/messages/${msgId}/pin`, { method: "POST" }),
  sendChannelMessage: (channelId, body) =>
    apiRequest(`/api/channels/${channelId}/messages`, { method: "POST", body: JSON.stringify(body) }),
  editChannelMessage: (channelId, msgId, content) =>
    apiRequest(`/api/channels/${channelId}/messages/${msgId}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteChannelMessage: (channelId, msgId) =>
    apiRequest(`/api/channels/${channelId}/messages/${msgId}`, { method: "DELETE" }),
  toggleReaction: (msgId, emoji) =>
    apiRequest(`/api/messages/${msgId}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) }),

  uploadFile: (file) => {
    const fd = new FormData();
    fd.append("file", file);
    return apiRequest("/api/upload", { method: "POST", body: fd });
  },
};

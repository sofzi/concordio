/** Discord-authentic User Settings, Server Settings, and Profile Popover UI module. */
import { api, setToken } from "./api.js";
import { icons } from "./icons.js";
import { SCREEN_QUALITY_PRESETS } from "./rtc.js";
import { sounds } from "./sounds.js";
import {
  $,
  avatarInner,
  closeFullscreenSettings,
  closeMobileDrawers,
  closeModal,
  escapeHtml,
  rtc,
  safeUploadPath,
  saveNavState,
  serverIconInner,
  showToast,
  state,
  ui,
} from "./state.js";
import { leaveVoiceChannel, renderVoiceStage } from "./ui_voice.js";

export function applyAppearancePrefs() {
  const theme = localStorage.getItem("sherex_theme") || "dark";
  if (theme === "dark") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const fz = localStorage.getItem("sherex_font_size") || "15";
  document.documentElement.style.setProperty("--chat-font-size", `${fz}px`);
}

function renderSwitch(id, checked) {
  return `
    <label class="dc-switch">
      <input type="checkbox" id="${id}" ${checked ? "checked" : ""} />
      <span class="dc-switch-slider"></span>
    </label>
  `;
}

export function openServerSettingsModal(srv, initialTab = "overview") {
  if (!srv) return;
  let activeTab = initialTab;

  const renderServerSettings = () => {
    const freshSrv = state.servers.find((s) => s.id === srv.id) || srv;
    const isOwner = freshSrv.owner_id === state.user.id;
    const fs = $("fullscreen-settings");
    closeMobileDrawers();
    closeModal();
    fs.innerHTML = `
      <nav class="fs-settings-sidebar">
        <div class="fs-settings-nav-inner">
          <div class="fs-settings-cat">${escapeHtml(freshSrv.name)}</div>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "overview" ? "active" : ""}" data-sstab="overview">${icons.settings} <span>Visão Geral</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "channels" ? "active" : ""}" data-sstab="channels">${icons.speaker} <span>Canais</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "members" ? "active" : ""}" data-sstab="members">${icons.members} <span>Cargos e Membros</span></button>
          ${isOwner ? `<button type="button" class="settings-tab-btn icon-inline ${activeTab === "bans" ? "active" : ""}" data-sstab="bans">${icons.close} <span>Banimentos</span></button>` : ""}
          ${
            !isOwner
              ? `<div class="fs-settings-nav-footer">
                   <button type="button" class="btn-danger btn-sm btn-full" id="fs-leave-srv-btn">Sair do Servidor</button>
                 </div>`
              : ""
          }
        </div>
      </nav>
      <div class="fs-settings-main">
        <div class="fs-settings-content" id="srv-settings-pane"></div>
        <div class="fs-settings-close-col">
          <button type="button" class="fs-esc-btn" id="close-srv-settings-x" title="Fechar (ESC)">
            <span class="fs-esc-circle">${icons.close}</span>
            <span>ESC</span>
          </button>
        </div>
      </div>
    `;
    fs.classList.remove("hidden");

    $("close-srv-settings-x").onclick = closeFullscreenSettings;
    fs.querySelectorAll("[data-sstab]").forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.sstab;
        renderServerSettings();
      };
    });
    $("fs-leave-srv-btn")?.addEventListener("click", async () => {
      await api.leaveServer(freshSrv.id);
      state.servers = await api.getServers();
      state.viewMode = "home";
      state.activeServerId = null;
      state.activeChannelId = null;
      saveNavState();
      closeFullscreenSettings();
      ui.renderAll();
      showToast(`Você saiu de ${freshSrv.name}.`, "info");
    });

    const pane = $("srv-settings-pane");
    if (activeTab === "overview") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Visão Geral do Servidor</h2>
        <div class="dc-account-card" style="padding:20px;margin-bottom:20px">
          <div style="display:flex;align-items:center;gap:18px;flex-wrap:wrap">
            <div class="server-icon" style="width:76px;height:76px;font-size:24px;background:${escapeHtml(freshSrv.icon_color || "#5865F2")}">
              ${serverIconInner(freshSrv)}
            </div>
            <div style="flex:1;min-width:180px">
              <div style="font-size:18px;font-weight:700">${escapeHtml(freshSrv.name)}</div>
              <div style="font-size:13px;color:var(--text-muted);margin-top:4px">
                ${freshSrv.members.length} membro(s) • Convite: <strong>${escapeHtml(freshSrv.invite_code)}</strong>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn-blurple btn-sm icon-inline" id="copy-srv-inv-btn">${icons.link} <span>Copiar Link</span></button>
              ${isOwner ? `<button type="button" class="btn-ghost btn-sm" id="regen-srv-inv-btn">Novo Código</button>` : ""}
            </div>
          </div>
        </div>
        ${
          isOwner
            ? `
          <form id="srv-edit-form" class="dc-account-fields" style="margin:0 0 24px">
            <div class="form-group">
              <label>NOME DO SERVIDOR</label>
              <input type="text" id="srv-edit-name" value="${escapeHtml(freshSrv.name)}" required />
            </div>
            <div class="dc-grid-srv">
              <div class="form-group">
                <label>COR DO ÍCONE</label>
                <input type="color" id="srv-edit-color" value="${escapeHtml(freshSrv.icon_color || "#5865F2")}" style="height:40px;padding:2px" />
              </div>
              <div class="form-group">
                <label>ÍCONE DO SERVIDOR</label>
                <input type="file" id="srv-icon-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
              </div>
            </div>
            <div><button type="submit" class="btn-green">Salvar Alterações</button></div>
          </form>
          <div class="dc-account-card" style="padding:18px;border-color:rgba(242,63,67,0.35)">
            <div style="font-weight:700;color:var(--red);margin-bottom:6px">Zona de Perigo</div>
            <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">Excluir este servidor apaga todos os canais e mensagens permanentemente.</p>
            <button type="button" class="btn-danger btn-sm" id="delete-srv-btn">Excluir Servidor</button>
          </div>
        `
            : `<p style="color:var(--text-muted)">Apenas o dono do servidor pode editar nome e ícone.</p>`
        }
      `;
      $("copy-srv-inv-btn").onclick = () => {
        const invUrl = `${location.origin}/?invite=${freshSrv.invite_code}`;
        navigator.clipboard?.writeText(invUrl);
        showToast("Link de convite copiado!", "success");
      };
      if (isOwner) {
        $("regen-srv-inv-btn").onclick = async () => {
          await api.regenerateInvite(freshSrv.id);
          state.servers = await api.getServers();
          renderServerSettings();
          showToast("Novo código de convite gerado!", "success");
        };
        $("delete-srv-btn").onclick = async () => {
          const typed = prompt(`Digite "${freshSrv.name}" para confirmar a exclusão do servidor:`);
          if (typed !== freshSrv.name) {
            if (typed !== null) showToast("Nome não confere.", "error");
            return;
          }
          await api.deleteServer(freshSrv.id);
          state.servers = await api.getServers();
          state.viewMode = "home";
          state.activeServerId = null;
          state.activeChannelId = null;
          saveNavState();
          closeFullscreenSettings();
          ui.renderAll();
          showToast("Servidor excluído.", "info");
        };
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
            await api.updateServer(freshSrv.id, body);
            state.servers = await api.getServers();
            ui.renderServerRail();
            ui.renderSidebar();
            renderServerSettings();
            showToast("Servidor atualizado!", "success");
          } catch (err) {
            showToast(err.message, "error");
          }
        });
      }
    } else if (activeTab === "channels") {
      pane.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:8px">
          <h2 class="dc-section-title" style="margin:0">Canais</h2>
          ${isOwner ? `<div style="display:flex;gap:8px"><button type="button" class="btn-blurple btn-sm" id="srv-add-text-btn">+ Canal de Texto</button><button type="button" class="btn-ghost btn-sm" id="srv-add-voice-btn">+ Canal de Voz</button></div>` : ""}
        </div>
        <div id="manage-channels-list" style="display:flex;flex-direction:column;gap:12px">
          ${freshSrv.channels
            .map(
              (c) => `
            <div class="dc-account-fields" style="margin:0;padding:12px" data-mch="${c.id}">
              <div class="channel-manage-row" style="margin:0">
                <span class="icon-inline">${c.type === "voice" ? icons.speaker : "#"}</span>
                <input type="text" data-ch-name value="${escapeHtml(c.name)}" ${isOwner ? "" : "disabled"} />
                ${
                  isOwner
                    ? `<button type="button" class="btn-green btn-sm" data-save-ch="${c.id}">Salvar</button>
                       <button type="button" class="btn-danger btn-sm" data-del-ch="${c.id}">${icons.close}</button>`
                    : ""
                }
              </div>
              ${
                c.type === "text"
                  ? `<div class="dc-grid-2" style="gap:10px">
                       <input type="text" data-ch-topic placeholder="Tópico do canal (ex: Chat geral)" value="${escapeHtml(c.topic || "")}" ${isOwner ? "" : "disabled"} style="background:var(--bg-input);border:none;border-radius:4px;padding:8px 10px;color:var(--text-primary);font-size:13px" />
                       <select data-ch-slow ${isOwner ? "" : "disabled"} style="background:var(--bg-input);border:none;border-radius:4px;padding:8px 10px;color:var(--text-primary);font-size:13px">
                         <option value="0" ${(c.slowmode_seconds || 0) === 0 ? "selected" : ""}>Modo Lento: Desativado</option>
                         <option value="5" ${c.slowmode_seconds === 5 ? "selected" : ""}>Modo Lento: 5 segundos</option>
                         <option value="10" ${c.slowmode_seconds === 10 ? "selected" : ""}>Modo Lento: 10 segundos</option>
                         <option value="30" ${c.slowmode_seconds === 30 ? "selected" : ""}>Modo Lento: 30 segundos</option>
                         <option value="60" ${c.slowmode_seconds === 60 ? "selected" : ""}>Modo Lento: 1 minuto</option>
                       </select>
                     </div>`
                  : ""
              }
            </div>
          `
            )
            .join("")}
        </div>
      `;
      $("srv-add-text-btn")?.addEventListener("click", () => {
        closeFullscreenSettings();
        ui.openCreateChannelModal("text");
      });
      $("srv-add-voice-btn")?.addEventListener("click", () => {
        closeFullscreenSettings();
        ui.openCreateChannelModal("voice");
      });
      if (isOwner) {
        pane.querySelectorAll("[data-save-ch]").forEach((btn) => {
          btn.onclick = async () => {
            const row = btn.closest("[data-mch]");
            const newName = row.querySelector("[data-ch-name]").value.trim();
            if (!newName) return;
            const topicEl = row.querySelector("[data-ch-topic]");
            const slowEl = row.querySelector("[data-ch-slow]");
            await api.updateChannel(freshSrv.id, btn.dataset.saveCh, {
              name: newName,
              topic: topicEl ? topicEl.value.trim() : undefined,
              slowmode_seconds: slowEl ? Number(slowEl.value) : undefined,
            });
            state.servers = await api.getServers();
            ui.renderAll();
            showToast("Canal atualizado!", "success");
          };
        });
        pane.querySelectorAll("[data-del-ch]").forEach((btn) => {
          btn.onclick = async () => {
            await api.deleteChannel(freshSrv.id, btn.dataset.delCh);
            state.servers = await api.getServers();
            ui.renderSidebar();
            renderServerSettings();
            showToast("Canal excluído!", "info");
          };
        });
      }
    } else if (activeTab === "members") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Cargos e Membros — ${freshSrv.members.length}</h2>
        <div id="manage-roles-list">
          ${freshSrv.members
            .map(
              (m) => `
            <div class="channel-manage-row" data-mrole="${m.id}">
              <span style="min-width:90px;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;color:${m.role_color ? escapeHtml(m.role_color) : "var(--text-primary)"}">${escapeHtml(m.display_name)}</span>
              <input type="text" placeholder="Cargo (ex: VIP)" value="${escapeHtml(m.role_name || "")}" ${isOwner ? "" : "disabled"} />
              <input type="color" value="${escapeHtml(m.role_color || "#F2F3F5")}" style="width:36px;height:28px;padding:1px" ${isOwner ? "" : "disabled"} />
              ${
                isOwner
                  ? `<button type="button" class="btn-ghost btn-sm" data-save-role="${m.id}">Salvar</button>
                     ${
                       m.id !== freshSrv.owner_id
                         ? `<button type="button" class="btn-ghost btn-sm" data-transfer-owner="${m.id}">Dono</button>
                            <button type="button" class="btn-danger btn-sm" data-kick-member="${m.id}">Expulsar</button>
                            <button type="button" class="btn-danger btn-sm" data-ban-member="${m.id}">Banir</button>`
                         : `<span class="dc-role-pill"><span class="dc-role-dot" style="background:var(--brand)"></span>Dono</span>`
                     }`
                  : ""
              }
            </div>
          `
            )
            .join("")}
        </div>
      `;
      if (isOwner) {
        pane.querySelectorAll("[data-save-role]").forEach((btn) => {
          btn.onclick = async () => {
            const row = btn.closest("[data-mrole]");
            const roleName = row.querySelector('input[type="text"]').value.trim();
            const roleColor = row.querySelector('input[type="color"]').value;
            await api.updateMemberRole(freshSrv.id, btn.dataset.saveRole, {
              role_name: roleName,
              role_color: roleColor,
            });
            state.servers = await api.getServers();
            ui.renderMembersSidebar();
            renderServerSettings();
            showToast("Cargo e cor atualizados!", "success");
          };
        });
        pane.querySelectorAll("[data-kick-member]").forEach((btn) => {
          btn.onclick = async () => {
            await api.kickMember(freshSrv.id, btn.dataset.kickMember);
            state.servers = await api.getServers();
            ui.renderMembersSidebar();
            renderServerSettings();
            showToast("Membro expulso do servidor.", "info");
          };
        });
        pane.querySelectorAll("[data-ban-member]").forEach((btn) => {
          btn.onclick = async () => {
            const reason = prompt("Motivo do banimento (opcional):") || "";
            await api.banMember(freshSrv.id, btn.dataset.banMember, reason);
            state.servers = await api.getServers();
            ui.renderMembersSidebar();
            renderServerSettings();
            showToast("Membro banido do servidor.", "info");
          };
        });
        pane.querySelectorAll("[data-transfer-owner]").forEach((btn) => {
          btn.onclick = async () => {
            await api.transferOwnership(freshSrv.id, btn.dataset.transferOwner);
            state.servers = await api.getServers();
            closeFullscreenSettings();
            ui.renderAll();
            showToast("Posse transferida!", "success");
          };
        });
      }
    } else if (activeTab === "bans" && isOwner) {
      pane.innerHTML = `<h2 class="dc-section-title">Banimentos</h2><p style="color:var(--text-muted)">Carregando...</p>`;
      api.getServerBans(freshSrv.id).then((bans) => {
        if (!bans.length) {
          pane.innerHTML = `<h2 class="dc-section-title">Banimentos</h2><p style="color:var(--text-muted)">Nenhum usuário banido neste servidor.</p>`;
          return;
        }
        pane.innerHTML = `
          <h2 class="dc-section-title">Banimentos — ${bans.length}</h2>
          <div style="display:flex;flex-direction:column;gap:8px">
            ${bans
              .map(
                (b) => `
              <div class="channel-manage-row">
                <span style="flex:1"><strong>${escapeHtml(b.display_name)}</strong> (@${escapeHtml(b.username)})${b.reason ? ` — ${escapeHtml(b.reason)}` : ""}</span>
                <button type="button" class="btn-ghost btn-sm" data-unban-id="${b.id}">Desbanir</button>
              </div>
            `
              )
              .join("")}
          </div>
        `;
        pane.querySelectorAll("[data-unban-id]").forEach((btn) => {
          btn.onclick = async () => {
            await api.unbanMember(freshSrv.id, btn.dataset.unbanId);
            renderServerSettings();
            showToast("Banimento removido.", "info");
          };
        });
      });
    }
  };

  renderServerSettings();
}

export async function openSettingsModal(initialTab = "account") {
  let inputs = [];
  let outputs = [];
  let cameras = [];
  let micTestStream = null;
  let micTestCtx = null;
  let micTestRaf = 0;

  const stopMicTest = () => {
    if (micTestRaf) cancelAnimationFrame(micTestRaf);
    micTestRaf = 0;
    if (micTestStream) {
      micTestStream.getTracks().forEach((t) => t.stop());
      micTestStream = null;
    }
    if (micTestCtx) {
      micTestCtx.close().catch(() => {});
      micTestCtx = null;
    }
  };

  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    inputs = devs.filter((d) => d.kind === "audioinput");
    outputs = devs.filter((d) => d.kind === "audiooutput");
    cameras = devs.filter((d) => d.kind === "videoinput");
  } catch {
    // Permission not granted yet
  }

  const validTabs = ["account", "profile", "privacy", "voice", "chat", "notifications", "keybinds"];
  let activeTab = validTabs.includes(initialTab) ? initialTab : "account";

  const renderSettingsModal = () => {
    const fs = $("fullscreen-settings");
    const u = state.user;
    closeMobileDrawers();
    closeModal();
    fs.innerHTML = `
      <nav class="fs-settings-sidebar">
        <div class="fs-settings-nav-inner">
          <div class="fs-settings-cat">CONFIGURAÇÕES DO USUÁRIO</div>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "account" ? "active" : ""}" data-stab="account">${icons.members} <span>Minha Conta</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "profile" ? "active" : ""}" data-stab="profile">${icons.edit} <span>Perfil</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "privacy" ? "active" : ""}" data-stab="privacy">${icons.pin} <span>Privacidade</span></button>
          <div class="fs-settings-cat">CONFIGURAÇÕES DO APP</div>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "voice" ? "active" : ""}" data-stab="voice">${icons.speaker} <span>Voz e Vídeo</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "chat" ? "active" : ""}" data-stab="chat">${icons.chat} <span>Aparência</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "notifications" ? "active" : ""}" data-stab="notifications">${icons.phone} <span>Notificações</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "keybinds" ? "active" : ""}" data-stab="keybinds">${icons.settings} <span>Atalhos</span></button>
          <div class="fs-settings-nav-footer">
            <button type="button" class="settings-tab-btn icon-inline" id="logout-btn" style="color:var(--red)"><span>Sair</span></button>
          </div>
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

    $("close-settings-x").addEventListener("click", () => {
      stopMicTest();
      closeFullscreenSettings();
    });
    $("logout-btn").addEventListener("click", () => {
      leaveVoiceChannel();
      setToken("");
      localStorage.removeItem("sherex_nav");
      state.user = null;
      state.servers = [];
      state.friendsData = { friends: [], incoming: [], outgoing: [] };
      state.messages = [];
      state.messageCache.clear();
      state.unreadChannels = {};
      state.unreadDms = {};
      state.viewMode = "home";
      state.activeServerId = null;
      state.activeChannelId = null;
      state.activeDmUserId = null;
      state.replyTo = null;
      state.typingUsers.clear();
      if (state.ws) state.ws.close();
      closeFullscreenSettings();
      history.pushState({}, "", "/");
      ui.bootstrap();
    });
    fs.querySelectorAll("[data-stab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopMicTest();
        activeTab = btn.dataset.stab;
        renderSettingsModal();
      });
    });

    const pane = $("settings-pane");
    const bannerSafe = safeUploadPath(u.banner_url || "");
    const bannerStyle = bannerSafe
      ? `background-color:${escapeHtml(u.avatar_color || "#5865F2")};background-image:url('${escapeHtml(bannerSafe)}');background-size:cover;background-position:center`
      : `background:${escapeHtml(u.avatar_color || "#5865F2")}`;

    if (activeTab === "account") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Minha Conta</h2>
        <div class="dc-account-card" style="margin-bottom:24px">
          <div class="dc-account-banner" style="${bannerStyle}"></div>
          <div class="dc-account-header">
            <div class="dc-account-identity">
              <div class="dc-account-avatar-wrap">
                <div class="avatar" style="background:${escapeHtml(u.avatar_color || "#5865F2")}">${avatarInner(u)}</div>
                <span class="status-dot ${u.status === "invisible" ? "offline" : u.status || "online"}"></span>
              </div>
              <div style="padding-bottom:6px">
                <div style="font-size:20px;font-weight:700">${escapeHtml(u.display_name)}</div>
                <div style="font-size:13px;color:var(--text-muted)">@${escapeHtml(u.username)}</div>
              </div>
            </div>
            <button type="button" class="btn-blurple btn-sm" id="go-edit-profile-btn">Editar Perfil de Usuário</button>
          </div>
          <div class="dc-account-fields">
            <div class="dc-field-row">
              <div><div class="dc-field-label">NOME EXIBIDO</div><div class="dc-field-val">${escapeHtml(u.display_name)}</div></div>
              <button type="button" class="btn-ghost btn-sm" id="acc-edit-name-btn">Editar</button>
            </div>
            <div class="dc-field-row">
              <div><div class="dc-field-label">NOME DE USUÁRIO</div><div class="dc-field-val">@${escapeHtml(u.username)}</div></div>
            </div>
            <div class="dc-field-row">
              <div><div class="dc-field-label">E-MAIL</div><div class="dc-field-val">${escapeHtml(u.email || "Não informado")}</div></div>
            </div>
          </div>
        </div>
        <form id="acc-security-form" class="dc-account-fields" style="margin:0 0 24px">
          <div style="font-weight:700;font-size:15px">Senha e Segurança</div>
          <div class="form-group">
            <label>NOVO E-MAIL (OPCIONAL)</label>
            <input type="email" id="sec-new-email" placeholder="${escapeHtml(u.email || "novo@email.com")}" />
          </div>
          <div class="form-group">
            <label>NOVA SENHA (OPCIONAL, MÍN. 8 CARACTERES)</label>
            <input type="password" id="sec-new-pass" minlength="8" placeholder="Deixe vazio para manter" />
          </div>
          <div class="form-group">
            <label>SENHA ATUAL (OBRIGATÓRIO PARA SALVAR)</label>
            <input type="password" id="sec-cur-pass" required placeholder="Digite sua senha atual" />
          </div>
          <div><button type="submit" class="btn-blurple btn-sm">Atualizar E-mail / Senha</button></div>
        </form>
        <div class="dc-account-card" style="padding:18px;border-color:rgba(242,63,67,0.35)">
          <div style="font-weight:700;color:var(--red);margin-bottom:6px">Remoção de Conta</div>
          <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">Excluir sua conta remove permanentemente seu usuário, amizades e histórico.</p>
          <button type="button" class="btn-danger btn-sm" id="acc-delete-btn">Excluir Conta</button>
        </div>
      `;
      $("go-edit-profile-btn").onclick = () => { activeTab = "profile"; renderSettingsModal(); };
      $("acc-edit-name-btn").onclick = () => { activeTab = "profile"; renderSettingsModal(); };
      $("acc-security-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const body = { current_password: $("sec-cur-pass").value };
        const em = $("sec-new-email").value.trim();
        const pw = $("sec-new-pass").value;
        if (em) body.new_email = em;
        if (pw) body.new_password = pw;
        if (!em && !pw) return showToast("Informe um novo e-mail ou nova senha.", "info");
        try {
          state.user = await api.updateSecurity(body);
          renderSettingsModal();
          showToast("Dados de segurança atualizados!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
      $("acc-delete-btn").onclick = async () => {
        const pw = prompt("Digite sua senha atual para EXCLUIR permanentemente sua conta:");
        if (!pw) return;
        try {
          await api.deleteAccount(pw);
          $("logout-btn").click();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    } else if (activeTab === "profile") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Perfil</h2>
        <div class="dc-profile-split">
          <form id="tab-profile-form">
            <div class="form-group">
              <label>NOME EXIBIDO</label>
              <input type="text" id="set-display-name" value="${escapeHtml(u.display_name)}" required />
            </div>
            <div class="form-group">
              <label>PRONOMES</label>
              <input type="text" id="set-pronouns" maxlength="40" value="${escapeHtml(u.pronouns || "")}" placeholder="ex: ele/dele, ela/dela" />
            </div>
            <div class="form-group">
              <label>STATUS PERSONALIZADO</label>
              <input type="text" id="set-custom-status" value="${escapeHtml(u.custom_status || "")}" placeholder="Jogando algo..." />
            </div>
            <div class="form-group">
              <label>SOBRE MIM (BIO)</label>
              <textarea id="set-about-me" rows="3" maxlength="300" placeholder="Conte um pouco sobre você (aceita **negrito**, links...)" style="width:100%;background:var(--bg-input);border:none;border-radius:4px;padding:10px;color:var(--text-primary);font-family:inherit;resize:vertical">${escapeHtml(u.about_me || "")}</textarea>
            </div>
            <div class="form-group">
              <label>STATUS</label>
              <select id="set-status">
                <option value="online" ${u.status === "online" ? "selected" : ""}>Online</option>
                <option value="idle" ${u.status === "idle" ? "selected" : ""}>Ausente</option>
                <option value="dnd" ${u.status === "dnd" ? "selected" : ""}>Não Perturbe</option>
                <option value="invisible" ${u.status === "invisible" ? "selected" : ""}>Invisível</option>
              </select>
            </div>
            <div class="form-group">
              <label>COR DO BANNER E AVATAR</label>
              <input type="color" id="set-avatar-color" value="${escapeHtml(u.avatar_color || "#5865F2")}" style="height:38px;padding:2px" />
            </div>
            <div class="form-group">
              <label>AVATAR</label>
              <input type="file" id="set-avatar-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
            </div>
            <div class="form-group">
              <label>IMAGEM DO BANNER</label>
              <input type="file" id="set-banner-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
            </div>
            <button type="submit" class="btn-green">Salvar Alterações</button>
          </form>

          <div class="dc-profile-preview-col">
            <div class="dc-field-label" style="margin-bottom:8px">PRÉVIA</div>
            <div class="dc-user-card">
              <div class="dc-user-card-banner" id="prev-banner" style="${bannerStyle}"></div>
              <div class="dc-user-card-avatar-wrap">
                <div class="avatar" id="prev-avatar" style="background:${escapeHtml(u.avatar_color || "#5865F2")}">${avatarInner(u)}</div>
                <span class="status-dot ${u.status}" id="prev-dot"></span>
              </div>
              <div class="dc-user-card-inner">
                <div class="dc-user-card-name" id="prev-name">${escapeHtml(u.display_name)}</div>
                <div class="dc-user-card-handle">@${escapeHtml(u.username)} <span id="prev-pronouns">${u.pronouns ? `• ${escapeHtml(u.pronouns)}` : ""}</span></div>
                <div id="prev-custom" style="font-size:12px;color:var(--text-secondary);margin-top:6px">${escapeHtml(u.custom_status || "")}</div>
                <div class="dc-card-subhead">SOBRE MIM</div>
                <div id="prev-about" style="font-size:12px;color:var(--text-secondary)">${escapeHtml(u.about_me || "Sem bio ainda.")}</div>
              </div>
            </div>
          </div>
        </div>
      `;

      $("set-display-name").addEventListener("input", (e) => { $("prev-name").textContent = e.target.value || u.username; });
      $("set-pronouns").addEventListener("input", (e) => { $("prev-pronouns").textContent = e.target.value ? `• ${e.target.value}` : ""; });
      $("set-custom-status").addEventListener("input", (e) => { $("prev-custom").textContent = e.target.value; });
      $("set-about-me").addEventListener("input", (e) => { $("prev-about").textContent = e.target.value || "Sem bio ainda."; });
      $("set-avatar-color").addEventListener("input", (e) => {
        $("prev-banner").style.backgroundColor = e.target.value;
        $("prev-avatar").style.background = e.target.value;
      });
      $("set-status").addEventListener("change", (e) => {
        $("prev-dot").className = `status-dot ${e.target.value === "invisible" ? "offline" : e.target.value}`;
      });

      $("tab-profile-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const body = {
            display_name: $("set-display-name").value.trim(),
            pronouns: $("set-pronouns").value.trim(),
            custom_status: $("set-custom-status").value.trim(),
            about_me: $("set-about-me").value.trim(),
            status: $("set-status").value,
            avatar_color: $("set-avatar-color").value,
          };
          const avatarFile = $("set-avatar-file").files?.[0];
          if (avatarFile) body.avatar_url = (await api.uploadFile(avatarFile)).url;
          const bannerFile = $("set-banner-file").files?.[0];
          if (bannerFile) body.banner_url = (await api.uploadFile(bannerFile)).url;
          state.user = await api.updateMe(body);
          ui.renderUserPanel();
          renderSettingsModal();
          showToast("Perfil atualizado!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    } else if (activeTab === "privacy") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Privacidade e Segurança</h2>
        <form id="tab-privacy-form" style="margin-bottom:24px">
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Permitir pedidos de amizade</div><div style="font-size:12px;color:var(--text-muted)">Outras pessoas podem enviar solicitações pelo seu @usuário.</div></div>
            ${renderSwitch("set-allow-friends", u.allow_friend_requests !== 0)}
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Permitir Mensagens Diretas (DM)</div><div style="font-size:12px;color:var(--text-muted)">Se desativado, amigos não conseguem enviar novas DMs para você.</div></div>
            ${renderSwitch("set-allow-dms", u.allow_dms !== 0)}
          </div>
          <div class="modal-actions" style="margin-top:16px">
            <button type="submit" class="btn-green">Salvar Privacidade</button>
          </div>
        </form>
        <div class="dc-field-label" style="margin-bottom:8px">USUÁRIOS BLOQUEADOS</div>
        <div id="blocked-users-list"><span style="font-size:13px;color:var(--text-muted)">Carregando...</span></div>
      `;
      $("tab-privacy-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        state.user = await api.updateMe({
          allow_friend_requests: $("set-allow-friends").checked,
          allow_dms: $("set-allow-dms").checked,
        });
        showToast("Privacidade atualizada!", "success");
      });
      api.getBlocks().then((blocks) => {
        const box = $("blocked-users-list");
        if (!box) return;
        if (!blocks.length) {
          box.innerHTML = `<span style="font-size:13px;color:var(--text-muted)">Você não bloqueou ninguém.</span>`;
          return;
        }
        box.innerHTML = blocks
          .map(
            (b) => `
          <div class="channel-manage-row">
            <span style="flex:1"><strong>${escapeHtml(b.display_name)}</strong> (@${escapeHtml(b.username)})</span>
            <button type="button" class="btn-ghost btn-sm" data-unblock-id="${b.id}">Desbloquear</button>
          </div>
        `
          )
          .join("");
        box.querySelectorAll("[data-unblock-id]").forEach((btn) => {
          btn.onclick = async () => {
            await api.unblockUser(btn.dataset.unblockId);
            renderSettingsModal();
            showToast("Usuário desbloqueado.", "info");
          };
        });
      });
    } else if (activeTab === "voice") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Configurações de Voz e Vídeo</h2>
        <form id="tab-voice-form">
          <div class="dc-grid-2">
            <div class="form-group">
              <label>DISPOSITIVO DE ENTRADA</label>
              <select id="set-audio-in">
                <option value="">Padrão do sistema</option>
                ${inputs.map((d) => `<option value="${escapeHtml(d.deviceId)}" ${rtc.inputDeviceId === d.deviceId ? "selected" : ""}>${escapeHtml(d.label || "Microfone")}</option>`).join("")}
              </select>
            </div>
            <div class="form-group">
              <label>DISPOSITIVO DE SAÍDA</label>
              <select id="set-audio-out">
                <option value="">Padrão do sistema</option>
                ${outputs.map((d) => `<option value="${escapeHtml(d.deviceId)}" ${rtc.outputDeviceId === d.deviceId ? "selected" : ""}>${escapeHtml(d.label || "Saída de áudio")}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="dc-grid-2">
            <div class="form-group">
              <label>CÂMERA (VÍDEO)</label>
              <select id="set-video-in">
                <option value="">Padrão do sistema</option>
                ${cameras.map((d) => `<option value="${escapeHtml(d.deviceId)}" ${rtc.videoDeviceId === d.deviceId ? "selected" : ""}>${escapeHtml(d.label || "Câmera")}</option>`).join("")}
              </select>
            </div>
            <div class="form-group">
              <label>QUALIDADE PADRÃO DA LIVE</label>
              <select id="set-live-quality">
                ${Object.entries(SCREEN_QUALITY_PRESETS).map(([k, v]) => `<option value="${k}" ${state.liveQuality === k ? "selected" : ""}>${escapeHtml(v.label)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="dc-account-fields" style="margin:0 0 16px;padding:12px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
              <span style="font-size:12px;font-weight:700;color:var(--text-muted)">TESTE DE MICROFONE</span>
              <button type="button" id="mic-test-btn" class="btn-blurple btn-sm">Testar Microfone</button>
            </div>
            <div style="height:8px;border-radius:4px;background:var(--bg-tertiary);overflow:hidden">
              <div id="mic-test-bar" style="height:100%;width:0%;background:var(--green);transition:width 0.06s linear"></div>
            </div>
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Supressão de Ruído</div><div style="font-size:12px;color:var(--text-muted)">Reduz teclado, ventilador e ruído ambiente (WebRTC nativo).</div></div>
            ${renderSwitch("set-noise-supp", rtc.noiseSuppression)}
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Cancelamento de Eco</div><div style="font-size:12px;color:var(--text-muted)">Evita retorno do áudio dos outros participantes.</div></div>
            ${renderSwitch("set-echo-cancel", rtc.echoCancellation)}
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Controle Automático de Ganho (AGC)</div><div style="font-size:12px;color:var(--text-muted)">Nivela automaticamente o volume do microfone.</div></div>
            ${renderSwitch("set-agc", rtc.autoGainControl)}
          </div>
          <div class="dc-switch-row">
            <div>
              <div style="font-weight:600">Push-to-Talk (Apertar para falar)</div>
              <div style="font-size:12px;color:var(--text-muted)">Tecla atual: <strong>${escapeHtml(state.pttKey)}</strong></div>
            </div>
            <div style="display:flex;align-items:center;gap:10px">
              <button type="button" id="record-ptt-btn" class="btn-ghost btn-sm">Alterar Tecla</button>
              ${renderSwitch("set-ptt", state.pttEnabled)}
            </div>
          </div>
          <div class="modal-actions" style="justify-content:space-between;margin-top:20px">
            <button type="button" id="test-sound-btn" class="btn-ghost btn-sm">Testar Som de Call</button>
            <button type="submit" class="btn-green">Salvar Voz e Vídeo</button>
          </div>
        </form>
      `;
      $("test-sound-btn").addEventListener("click", () => sounds.join());
      $("mic-test-btn").addEventListener("click", async () => {
        const btn = $("mic-test-btn");
        const bar = $("mic-test-bar");
        if (micTestStream) {
          stopMicTest();
          btn.textContent = "Testar Microfone";
          if (bar) bar.style.width = "0%";
          return;
        }
        try {
          const devId = $("set-audio-in").value;
          micTestStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: $("set-echo-cancel").checked,
              noiseSuppression: $("set-noise-supp").checked,
              autoGainControl: $("set-agc").checked,
              ...(devId ? { deviceId: { exact: devId } } : {}),
            },
            video: false,
          });
          micTestCtx = new (window.AudioContext || window.webkitAudioContext)();
          const src = micTestCtx.createMediaStreamSource(micTestStream);
          const analyser = micTestCtx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);
          btn.textContent = "Parar Teste";
          const tick = () => {
            if (!micTestStream || !$("mic-test-bar")) return;
            analyser.getByteFrequencyData(data);
            const avg = data.reduce((a, b) => a + b, 0) / data.length;
            $("mic-test-bar").style.width = `${Math.min(100, Math.round((avg / 70) * 100))}%`;
            micTestRaf = requestAnimationFrame(tick);
          };
          tick();
        } catch {
          showToast("Permita o acesso ao microfone para testar.", "error");
        }
      });
      $("record-ptt-btn").addEventListener("click", () => {
        const btn = $("record-ptt-btn");
        btn.textContent = "Pressione...";
        const onKey = (ev) => {
          ev.preventDefault();
          state.pttKey = ev.code;
          localStorage.setItem("sherex_ptt_key", ev.code);
          btn.textContent = "Alterar Tecla";
          window.removeEventListener("keydown", onKey);
          renderSettingsModal();
        };
        window.addEventListener("keydown", onKey, { once: true });
      });
      $("tab-voice-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        stopMicTest();
        const ptt = $("set-ptt").checked;
        state.pttEnabled = ptt;
        localStorage.setItem("sherex_ptt", ptt ? "1" : "0");
        rtc.setPushToTalk(ptt);
        state.liveQuality = $("set-live-quality").value;
        localStorage.setItem("sherex_live_quality", state.liveQuality);
        rtc.screenQuality = state.liveQuality;
        rtc.setVideoDevice($("set-video-in").value);
        await rtc.setAudioProcessing({
          echoCancellation: $("set-echo-cancel").checked,
          noiseSuppression: $("set-noise-supp").checked,
          autoGainControl: $("set-agc").checked,
        });
        await rtc.setInputDevice($("set-audio-in").value);
        await rtc.setOutputDevice($("set-audio-out").value);
        renderVoiceStage();
        showToast("Configurações de voz salvas!", "success");
      });
    } else if (activeTab === "chat") {
      const curTheme = localStorage.getItem("sherex_theme") || "dark";
      const curFont = localStorage.getItem("sherex_font_size") || "15";
      pane.innerHTML = `
        <h2 class="dc-section-title">Aparência</h2>
        <div class="dc-account-card" style="padding:14px 16px;margin-bottom:20px;background:var(--bg-primary)">
          <div style="display:flex;gap:14px;align-items:flex-start">
            <div class="avatar" style="width:40px;height:40px;flex-shrink:0;background:${escapeHtml(u.avatar_color || "#5865F2")}">${avatarInner(u)}</div>
            <div>
              <div style="font-weight:600;font-size:15px">${escapeHtml(u.display_name)} <span style="font-size:11px;color:var(--text-muted);font-weight:400">Hoje às 12:00</span></div>
              <div style="margin-top:2px;font-size:14px">Veja como o tema e a fonte aparecem no Sherex!</div>
            </div>
          </div>
        </div>
        <form id="tab-chat-form">
          <div class="dc-grid-2">
            <div class="form-group">
              <label>TEMA DO CLIENTE</label>
              <select id="set-theme">
                <option value="dark" ${curTheme === "dark" ? "selected" : ""}>Escuro Padrão (Discord)</option>
                <option value="amoled" ${curTheme === "amoled" ? "selected" : ""}>Meia-Noite (AMOLED)</option>
                <option value="light" ${curTheme === "light" ? "selected" : ""}>Claro</option>
              </select>
            </div>
            <div class="form-group">
              <label>ESCALA DE FONTE</label>
              <select id="set-font-size">
                <option value="14" ${curFont === "14" ? "selected" : ""}>Pequena (14px)</option>
                <option value="15" ${curFont === "15" ? "selected" : ""}>Padrão (15px)</option>
                <option value="16" ${curFont === "16" ? "selected" : ""}>Grande (16px)</option>
              </select>
            </div>
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Modo Compacto</div><div style="font-size:12px;color:var(--text-muted)">Reduz o espaçamento vertical entre mensagens.</div></div>
            ${renderSwitch("set-compact-chat", state.compactChat)}
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Sons do Aplicativo</div><div style="font-size:12px;color:var(--text-muted)">Tocar efeitos ao entrar/sair de calls e receber mensagens.</div></div>
            ${renderSwitch("set-sounds-enabled", state.soundsEnabled)}
          </div>
          <div class="dc-switch-row">
            <div><div style="font-weight:600">Barra de Membros</div><div style="font-size:12px;color:var(--text-muted)">Exibir lista lateral de membros nos servidores por padrão.</div></div>
            ${renderSwitch("set-show-members", state.showMembers)}
          </div>
          <div class="modal-actions" style="margin-top:18px">
            <button type="submit" class="btn-green">Aplicar Aparência</button>
          </div>
        </form>
      `;
      $("tab-chat-form").addEventListener("submit", (e) => {
        e.preventDefault();
        localStorage.setItem("sherex_theme", $("set-theme").value);
        localStorage.setItem("sherex_font_size", $("set-font-size").value);
        applyAppearancePrefs();
        state.compactChat = $("set-compact-chat").checked;
        state.soundsEnabled = $("set-sounds-enabled").checked;
        state.showMembers = $("set-show-members").checked;
        localStorage.setItem("sherex_compact", state.compactChat ? "1" : "0");
        localStorage.setItem("sherex_sounds", state.soundsEnabled ? "1" : "0");
        ui.renderChatMessages(false);
        ui.renderMembersSidebar();
        showToast("Aparência aplicada!", "success");
      });
    } else if (activeTab === "notifications") {
      const deskNotif = localStorage.getItem("sherex_desktop_notif") === "1";
      const dndMute = localStorage.getItem("sherex_dnd_mute") !== "0";
      pane.innerHTML = `
        <h2 class="dc-section-title">Notificações</h2>
        <div class="dc-switch-row">
          <div><div style="font-weight:600">Notificações na Área de Trabalho</div><div style="font-size:12px;color:var(--text-muted)">Exibir avisos do navegador quando receber menções ou DMs em segundo plano.</div></div>
          ${renderSwitch("set-desk-notif", deskNotif)}
        </div>
        <div class="dc-switch-row">
          <div><div style="font-weight:600">Silenciar sons no modo Não Perturbe</div><div style="font-size:12px;color:var(--text-muted)">Impede toques de mensagens e notificações quando estiver em Não Perturbe.</div></div>
          ${renderSwitch("set-dnd-mute", dndMute)}
        </div>
      `;
      $("set-desk-notif").addEventListener("change", async (e) => {
        if (e.target.checked && "Notification" in window && Notification.permission !== "granted") {
          const perm = await Notification.requestPermission();
          if (perm !== "granted") {
            e.target.checked = false;
            showToast("Permissão de notificação negada pelo navegador.", "error");
            return;
          }
        }
        localStorage.setItem("sherex_desktop_notif", e.target.checked ? "1" : "0");
        showToast("Preferência de notificação salva!", "success");
      });
      $("set-dnd-mute").addEventListener("change", (e) => {
        localStorage.setItem("sherex_dnd_mute", e.target.checked ? "1" : "0");
        showToast("Preferência salva!", "success");
      });
    } else if (activeTab === "keybinds") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Atalhos de Teclado</h2>
        <div class="dc-account-fields" style="margin:0">
          <div class="dc-field-row"><div><div class="dc-field-label">BUSCAR MENSAGENS</div><div class="dc-field-val">Abrir pesquisa no canal ou DM atual</div></div><span class="dc-role-pill">Ctrl + F</span></div>
          <div class="dc-field-row"><div><div class="dc-field-label">EDITAR ÚLTIMA MENSAGEM</div><div class="dc-field-val">Com a barra de texto vazia</div></div><span class="dc-role-pill">Seta ↑</span></div>
          <div class="dc-field-row"><div><div class="dc-field-label">FECHAR CONFIGURAÇÕES / CANCELAR RESPOSTA</div><div class="dc-field-val">Fecha telas sobrepostas</div></div><span class="dc-role-pill">ESC</span></div>
          <div class="dc-field-row">
            <div><div class="dc-field-label">PUSH-TO-TALK</div><div class="dc-field-val">Ativo na aba Voz e Vídeo</div></div>
            <span class="dc-role-pill">${escapeHtml(state.pttKey)}</span>
          </div>
        </div>
      `;
    }
  };

  renderSettingsModal();
}

export function toggleProfilePopover() {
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
      <span class="status-dot ${u.status === "invisible" ? "offline" : u.status || "online"}"></span>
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
      ui.renderUserPanel();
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

export function bindSettingsControls() {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const fs = $("fullscreen-settings");
      if (fs && !fs.classList.contains("hidden")) {
        closeFullscreenSettings();
      }
    }
  });

  $("settings-btn").addEventListener("click", () => {
    $("profile-popover")?.classList.add("hidden");
    openSettingsModal("account");
  });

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
}

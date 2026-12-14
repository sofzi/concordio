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
  saveNavState,
  serverIconInner,
  showToast,
  state,
  ui,
} from "./state.js";
import { leaveVoiceChannel, renderVoiceStage } from "./ui_voice.js";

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
          ${
            !isOwner
              ? `<div style="margin-top:auto;padding-top:14px;border-top:1px solid var(--divider)">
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
            <button type="button" class="btn-blurple btn-sm icon-inline" id="copy-srv-inv-btn">${icons.link} <span>Copiar Link</span></button>
          </div>
        </div>
        ${
          isOwner
            ? `
          <form id="srv-edit-form" class="dc-account-fields" style="margin:0">
            <div class="form-group">
              <label>NOME DO SERVIDOR</label>
              <input type="text" id="srv-edit-name" value="${escapeHtml(freshSrv.name)}" required />
            </div>
            <div style="display:grid;grid-template-columns:120px 1fr;gap:14px">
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
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px">
          <h2 class="dc-section-title" style="margin:0">Canais</h2>
          ${isOwner ? `<div style="display:flex;gap:8px"><button type="button" class="btn-blurple btn-sm" id="srv-add-text-btn">+ Canal de Texto</button><button type="button" class="btn-ghost btn-sm" id="srv-add-voice-btn">+ Canal de Voz</button></div>` : ""}
        </div>
        <div id="manage-channels-list">
          ${freshSrv.channels
            .map(
              (c) => `
            <div class="channel-manage-row" data-mch="${c.id}">
              <span class="icon-inline">${c.type === "voice" ? icons.speaker : "#"}</span>
              <input type="text" value="${escapeHtml(c.name)}" ${isOwner ? "" : "disabled"} />
              ${
                isOwner
                  ? `<button type="button" class="btn-ghost btn-sm" data-save-ch="${c.id}">Salvar</button>
                     <button type="button" class="btn-danger btn-sm" data-del-ch="${c.id}">${icons.close}</button>`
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
            const newName = row.querySelector("input").value.trim();
            if (!newName) return;
            await api.updateChannel(freshSrv.id, btn.dataset.saveCh, newName);
            state.servers = await api.getServers();
            ui.renderSidebar();
            showToast("Canal renomeado!", "success");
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
                            <button type="button" class="btn-danger btn-sm" data-kick-member="${m.id}">Expulsar</button>`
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
            try {
              await api.kickMember(freshSrv.id, btn.dataset.kickMember);
              state.servers = await api.getServers();
              ui.renderMembersSidebar();
              renderServerSettings();
              showToast("Membro expulso do servidor.", "info");
            } catch (err) {
              showToast(err.message, "error");
            }
          };
        });
        pane.querySelectorAll("[data-transfer-owner]").forEach((btn) => {
          btn.onclick = async () => {
            try {
              await api.transferOwnership(freshSrv.id, btn.dataset.transferOwner);
              state.servers = await api.getServers();
              closeFullscreenSettings();
              ui.renderAll();
              showToast("Posse transferida!", "success");
            } catch (err) {
              showToast(err.message, "error");
            }
          };
        });
      }
    }
  };

  renderServerSettings();
}

export async function openSettingsModal(initialTab = "account") {
  let inputs = [];
  let outputs = [];
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    inputs = devs.filter((d) => d.kind === "audioinput");
    outputs = devs.filter((d) => d.kind === "audiooutput");
  } catch {
    // Permission not granted yet
  }

  let activeTab = ["account", "profile", "voice", "chat"].includes(initialTab)
    ? initialTab
    : "account";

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
          <div class="fs-settings-cat">CONFIGURAÇÕES DO APP</div>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "voice" ? "active" : ""}" data-stab="voice">${icons.speaker} <span>Voz e Vídeo</span></button>
          <button type="button" class="settings-tab-btn icon-inline ${activeTab === "chat" ? "active" : ""}" data-stab="chat">${icons.chat} <span>Aparência</span></button>
          <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--divider)">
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

    $("close-settings-x").addEventListener("click", closeFullscreenSettings);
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
      if (state.ws) state.ws.close();
      closeFullscreenSettings();
      history.pushState({}, "", "/");
      ui.bootstrap();
    });
    fs.querySelectorAll("[data-stab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.stab;
        renderSettingsModal();
      });
    });

    const pane = $("settings-pane");
    if (activeTab === "account") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Minha Conta</h2>
        <div class="dc-account-card">
          <div class="dc-account-banner" style="background:${escapeHtml(u.avatar_color || "#5865F2")}"></div>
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
              <div>
                <div class="dc-field-label">NOME EXIBIDO</div>
                <div class="dc-field-val">${escapeHtml(u.display_name)}</div>
              </div>
              <button type="button" class="btn-ghost btn-sm" id="acc-edit-name-btn">Editar</button>
            </div>
            <div class="dc-field-row">
              <div>
                <div class="dc-field-label">NOME DE USUÁRIO</div>
                <div class="dc-field-val">@${escapeHtml(u.username)}</div>
              </div>
            </div>
            <div class="dc-field-row">
              <div>
                <div class="dc-field-label">E-MAIL</div>
                <div class="dc-field-val">${escapeHtml(u.email || "Não informado")}</div>
              </div>
            </div>
            <div class="dc-field-row">
              <div>
                <div class="dc-field-label">STATUS PERSONALIZADO</div>
                <div class="dc-field-val">${escapeHtml(u.custom_status || "Nenhum")}</div>
              </div>
              <button type="button" class="btn-ghost btn-sm" id="acc-edit-status-btn">Editar</button>
            </div>
          </div>
        </div>
      `;
      $("go-edit-profile-btn").onclick = () => {
        activeTab = "profile";
        renderSettingsModal();
      };
      $("acc-edit-name-btn").onclick = () => {
        activeTab = "profile";
        renderSettingsModal();
      };
      $("acc-edit-status-btn").onclick = () => {
        activeTab = "profile";
        renderSettingsModal();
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
              <label>STATUS PERSONALIZADO</label>
              <input type="text" id="set-custom-status" value="${escapeHtml(u.custom_status || "")}" placeholder="Jogando algo..." />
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
              <label>AVATAR (APAGA O ANTIGO AUTOMATICAMENTE)</label>
              <input type="file" id="set-avatar-file" accept=".png,.jpg,.jpeg,.gif,.webp" />
            </div>
            <button type="submit" class="btn-green">Salvar Alterações</button>
          </form>

          <div>
            <div class="dc-field-label" style="margin-bottom:8px">PRÉVIA</div>
            <div class="dc-user-card">
              <div class="dc-user-card-banner" id="prev-banner" style="background:${escapeHtml(u.avatar_color || "#5865F2")}"></div>
              <div class="dc-user-card-avatar-wrap">
                <div class="avatar" id="prev-avatar" style="background:${escapeHtml(u.avatar_color || "#5865F2")}">${avatarInner(u)}</div>
                <span class="status-dot ${u.status}" id="prev-dot"></span>
              </div>
              <div class="dc-user-card-inner">
                <div class="dc-user-card-name" id="prev-name">${escapeHtml(u.display_name)}</div>
                <div class="dc-user-card-handle">@${escapeHtml(u.username)}</div>
                <div id="prev-custom" style="font-size:12px;color:var(--text-secondary);margin-top:6px">${escapeHtml(u.custom_status || "")}</div>
              </div>
            </div>
          </div>
        </div>
      `;

      // Live preview bindings
      $("set-display-name").addEventListener("input", (e) => {
        $("prev-name").textContent = e.target.value || u.username;
      });
      $("set-custom-status").addEventListener("input", (e) => {
        $("prev-custom").textContent = e.target.value;
      });
      $("set-avatar-color").addEventListener("input", (e) => {
        $("prev-banner").style.background = e.target.value;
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
          ui.renderUserPanel();
          renderSettingsModal();
          showToast("Perfil atualizado!", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    } else if (activeTab === "voice") {
      pane.innerHTML = `
        <h2 class="dc-section-title">Configurações de Voz e Vídeo</h2>
        <form id="tab-voice-form">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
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
        <h2 class="dc-section-title">Aparência</h2>
        <div class="dc-account-card" style="padding:14px 16px;margin-bottom:20px;background:#313338">
          <div style="display:flex;gap:14px;align-items:flex-start">
            <div class="avatar" style="width:40px;height:40px;flex-shrink:0;background:${escapeHtml(u.avatar_color || "#5865F2")}">${avatarInner(u)}</div>
            <div>
              <div style="font-weight:600;font-size:15px">${escapeHtml(u.display_name)} <span style="font-size:11px;color:var(--text-muted);font-weight:400">Hoje às 12:00</span></div>
              <div style="margin-top:2px;font-size:14px">Veja como as mensagens aparecem no chat do Sherex!</div>
            </div>
          </div>
        </div>
        <form id="tab-chat-form">
          <div class="dc-switch-row">
            <div>
              <div style="font-weight:600">Modo Compacto</div>
              <div style="font-size:12px;color:var(--text-muted)">Reduz o espaçamento vertical entre mensagens.</div>
            </div>
            ${renderSwitch("set-compact-chat", state.compactChat)}
          </div>
          <div class="dc-switch-row">
            <div>
              <div style="font-weight:600">Sons do Aplicativo</div>
              <div style="font-size:12px;color:var(--text-muted)">Tocar efeitos ao entrar/sair de calls e receber mensagens.</div>
            </div>
            ${renderSwitch("set-sounds-enabled", state.soundsEnabled)}
          </div>
          <div class="dc-switch-row">
            <div>
              <div style="font-weight:600">Barra de Membros</div>
              <div style="font-size:12px;color:var(--text-muted)">Exibir lista lateral de membros nos servidores por padrão.</div>
            </div>
            ${renderSwitch("set-show-members", state.showMembers)}
          </div>
          <div class="modal-actions" style="margin-top:18px">
            <button type="submit" class="btn-green">Aplicar Preferências</button>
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
        ui.renderChatMessages(false);
        ui.renderMembersSidebar();
        showToast("Preferências aplicadas!", "success");
      });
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

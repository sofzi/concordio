/** Voice channel, DM call, webcam, and screen-share UI module for Sherex. */
import { icons } from "./icons.js";
import { SCREEN_QUALITY_PRESETS } from "./rtc.js";
import { sounds } from "./sounds.js";
import {
  $,
  closeMobileDrawers,
  closeModal,
  dmChannelIdFor,
  escapeHtml,
  findChannelById,
  initials,
  openModal,
  rtc,
  showToast,
  state,
  ui,
  wsSend,
} from "./state.js";

export async function joinVoiceChannel(channelId) {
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
  if (state.soundsEnabled) sounds.join();
  wsSend({
    type: "voice_join",
    channel_id: channelId,
    muted: state.muted,
    deafened: state.deafened,
  });
  ui.renderUserPanel();
  renderVoiceStage();
}

export function leaveVoiceChannel() {
  if (!state.voiceChannelId) return;
  rtc.leaveChannel();
  if (state.soundsEnabled) sounds.leave();
  wsSend({ type: "voice_leave" });
  state.voiceChannelId = null;
  state.dmVoiceParticipants = [];
  ui.renderUserPanel();
  renderVoiceStage();
  ui.renderSidebar();
}

export async function startDmCall(friend) {
  const dmChId = dmChannelIdFor(state.user.id, friend.id);
  wsSend({ type: "dm_call_signal", target_user_id: friend.id, action: "invite" });
  showToast(`Chamando ${friend.display_name}...`, "info");
  await joinVoiceChannel(dmChId);
}

export function openIncomingCallModal(fromUser) {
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

export function renderVoiceStage() {
  const stage = $("voice-stage");
  if (!stage) return;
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
  const streams = rtc.getScreenStreams();
  const activeVideoKeys = new Set(streams.map((s) => `${s.userId}:${s.kind}:${s.stream.id}`));
  const activeParticipantIds = new Set(participants.map((p) => p.user_id));

  // Remove stale video tiles and departed participant tiles without interrupting active streams/sliders
  grid.querySelectorAll("[data-video-tile-key]").forEach((el) => {
    if (!activeVideoKeys.has(el.dataset.videoTileKey)) el.remove();
  });
  grid.querySelectorAll("[data-participant-tile]").forEach((el) => {
    if (!activeParticipantIds.has(el.dataset.participantTile)) el.remove();
  });

  for (const scr of streams) {
    const key = `${scr.userId}:${scr.kind}:${scr.stream.id}`;
    const owner = participants.find((p) => p.user_id === scr.userId);
    let tile = grid.querySelector(`[data-video-tile-key="${key}"]`);
    if (!tile) {
      tile = document.createElement("div");
      tile.dataset.videoTileKey = key;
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

      grid.prepend(tile);
    }
  }

  for (const p of participants) {
    let tile = grid.querySelector(`[data-participant-tile="${p.user_id}"]`);
    if (tile) {
      tile.className = `voice-tile ${p.speaking ? "speaking" : ""}`;
      const nameEl = tile.querySelector(".voice-tile-name");
      if (nameEl) nameEl.innerHTML = `${escapeHtml(p.display_name)} ${p.muted ? icons.micOff : ""}`;
      continue;
    }

    tile = document.createElement("div");
    tile.dataset.participantTile = p.user_id;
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

      const activeSrv = state.servers.find((s) =>
        s.channels.some((c) => c.id === state.voiceChannelId)
      );
      if (activeSrv && activeSrv.owner_id === state.user.id) {
        const modRow = document.createElement("div");
        modRow.style.cssText = "display:flex;gap:6px;margin-top:6px";
        modRow.innerHTML = `
          <button type="button" class="btn-ghost btn-sm" data-vmod="mute">Mutar</button>
          <button type="button" class="btn-danger btn-sm" data-vmod="kick">Desconectar</button>
        `;
        modRow.querySelectorAll("[data-vmod]").forEach((btn) => {
          btn.onclick = () => {
            wsSend({
              type: "voice_mod",
              channel_id: state.voiceChannelId,
              target_user_id: p.user_id,
              action: btn.dataset.vmod,
            });
            showToast(btn.dataset.vmod === "mute" ? "Membro mutado na call." : "Membro desconectado da call.", "info");
          };
        });
        tile.appendChild(modRow);
      }
    }

    grid.appendChild(tile);
  }
}

export function bindVoiceControls() {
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
      ui.renderUserPanel();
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
      ui.renderUserPanel();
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
        ui.renderUserPanel();
        renderVoiceStage();
      } catch {
        showToast("Transmissão de tela cancelada ou não suportada.", "info");
      }
    });
  });

  $("mic-btn").addEventListener("click", () => {
    state.muted = !state.muted;
    rtc.setMuted(state.muted);
    if (state.soundsEnabled) {
      if (state.muted) sounds.mute();
      else sounds.unmute();
    }
    wsSend({ type: "voice_state", muted: state.muted });
    ui.renderUserPanel();
  });

  $("deafen-btn").addEventListener("click", () => {
    state.deafened = !state.deafened;
    rtc.setDeafened(state.deafened);
    if (state.soundsEnabled) {
      if (state.deafened) sounds.mute();
      else sounds.unmute();
    }
    wsSend({ type: "voice_state", deafened: state.deafened, muted: state.muted || state.deafened });
    ui.renderUserPanel();
  });
}

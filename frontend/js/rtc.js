/** WebRTC voice call & screen-sharing manager for Sherex. */
import { api } from "./api.js";

const DEFAULT_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

export const SCREEN_QUALITY_PRESETS = {
  "720p30": { width: 1280, height: 720, frameRate: 30, maxBitrate: 2_500_000, label: "720p • 30 FPS (Leve)" },
  "720p60": { width: 1280, height: 720, frameRate: 60, maxBitrate: 4_000_000, label: "720p • 60 FPS (Fluida)" },
  "1080p30": { width: 1920, height: 1080, frameRate: 30, maxBitrate: 4_500_000, label: "1080p • 30 FPS (HD)" },
  "1080p60": { width: 1920, height: 1080, frameRate: 60, maxBitrate: 7_500_000, label: "1080p • 60 FPS (Máxima)" },
};

export class RtcManager {
  constructor({ onScreenStreamsChanged, onSpeakingChanged, sendSignal }) {
    this.onScreenStreamsChanged = onScreenStreamsChanged;
    this.onSpeakingChanged = onSpeakingChanged;
    this.sendSignal = sendSignal;

    this.myUserId = null;
    this.channelId = null;
    this.localAudioStream = null;
    this.localScreenStream = null;
    this.localCameraStream = null;
    this.screenQuality = "720p30";
    this.iceServers = DEFAULT_ICE_SERVERS;
    this._iceLoaded = false;

    this.muted = false;
    this.deafened = false;
    this.pttEnabled = false;
    this.pttActive = false;
    this.inputDeviceId = localStorage.getItem("sherex_input_device") || "";
    this.outputDeviceId = localStorage.getItem("sherex_output_device") || "";
    this.videoDeviceId = localStorage.getItem("sherex_video_device") || "";
    this.echoCancellation = localStorage.getItem("sherex_echo") !== "0";
    this.noiseSuppression = localStorage.getItem("sherex_noise") !== "0";
    this.autoGainControl = localStorage.getItem("sherex_agc") !== "0";

    // peerId -> RTCPeerConnection
    this.peers = new Map();
    // peerId -> MediaStream
    this.remoteStreams = new Map();
    // peerId -> HTMLAudioElement
    this.audioElements = new Map();
    // peerId -> { ctx, gainNode, source }
    this.peerGains = new Map();
    // peerId -> volume percentage (0..200)
    this.peerVolumes = new Map();

    this._audioCtx = null;
    this._sharedOutCtx = null;
    this._pendingIce = new Map();
    this._vadTimer = null;
    this._lastSpeaking = false;
  }

  async joinChannel(channelId, myUserId, { muted = false, deafened = false } = {}) {
    if (this.channelId && this.channelId !== channelId) {
      this.leaveChannel();
    }
    this.channelId = channelId;
    this.myUserId = myUserId;
    this.muted = muted;
    this.deafened = deafened;

    if (!this._iceLoaded) {
      try {
        const cfg = await api.getRtcConfig();
        if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length > 0) {
          this.iceServers = cfg.iceServers;
          this._iceLoaded = true;
        }
      } catch {
        // Keep default STUN servers
      }
    }
    if (!this.localAudioStream) {
      await this._acquireMic();
    }
  }

  async _acquireMic() {
    try {
      const audioConstraints = {
        echoCancellation: this.echoCancellation,
        noiseSuppression: this.noiseSuppression,
        autoGainControl: this.autoGainControl,
      };
      if (this.inputDeviceId) {
        audioConstraints.deviceId = { exact: this.inputDeviceId };
      }
      this.localAudioStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });
      this.localAudioStream.getAudioTracks().forEach((t) => {
        if ("contentHint" in t) t.contentHint = "speech";
      });
      this.applyMuteState();
      this._startVoiceActivityDetection();
    } catch (err) {
      console.warn("Microfone indisponível, entrando apenas para ouvir:", err);
    }
  }

  async setInputDevice(deviceId) {
    this.inputDeviceId = deviceId || "";
    localStorage.setItem("sherex_input_device", this.inputDeviceId);
    if (!this.channelId) return;

    if (this.localAudioStream) {
      this._stopVoiceActivityDetection();
      this.localAudioStream.getTracks().forEach((t) => t.stop());
      this.localAudioStream = null;
    }
    await this._acquireMic();
    if (this.localAudioStream) {
      const newTrack = this.localAudioStream.getAudioTracks()[0];
      if (newTrack) {
        for (const pc of this.peers.values()) {
          const sender = pc.getSenders().find((s) => s.track && s.track.kind === "audio");
          if (sender) await sender.replaceTrack(newTrack);
        }
      }
    }
  }

  async setOutputDevice(deviceId) {
    this.outputDeviceId = deviceId || "";
    localStorage.setItem("sherex_output_device", this.outputDeviceId);
    if (this._sharedOutCtx && typeof this._sharedOutCtx.setSinkId === "function" && this.outputDeviceId) {
      this._sharedOutCtx.setSinkId(this.outputDeviceId).catch(() => {});
    }
    for (const audio of this.audioElements.values()) {
      if (typeof audio.setSinkId === "function" && this.outputDeviceId) {
        audio.setSinkId(this.outputDeviceId).catch(() => {});
      }
    }
  }

  setVideoDevice(deviceId) {
    this.videoDeviceId = deviceId || "";
    localStorage.setItem("sherex_video_device", this.videoDeviceId);
  }

  async setAudioProcessing({ echoCancellation, noiseSuppression, autoGainControl }) {
    this.echoCancellation = Boolean(echoCancellation);
    this.noiseSuppression = Boolean(noiseSuppression);
    this.autoGainControl = Boolean(autoGainControl);
    localStorage.setItem("sherex_echo", this.echoCancellation ? "1" : "0");
    localStorage.setItem("sherex_noise", this.noiseSuppression ? "1" : "0");
    localStorage.setItem("sherex_agc", this.autoGainControl ? "1" : "0");
    if (this.channelId) {
      await this.setInputDevice(this.inputDeviceId);
    }
  }

  leaveChannel() {
    this._stopVoiceActivityDetection();
    this.stopScreenShare(false);
    this.stopCamera(false);

    for (const pc of this.peers.values()) {
      pc.close();
    }
    this.peers.clear();
    this.remoteStreams.clear();

    for (const g of this.peerGains.values()) {
      try {
        g.source.disconnect();
        g.gainNode.disconnect();
      } catch {
        // Ignore
      }
    }
    this.peerGains.clear();
    if (this._sharedOutCtx) {
      this._sharedOutCtx.close().catch(() => {});
      this._sharedOutCtx = null;
    }
    this._pendingIce.clear();

    for (const audio of this.audioElements.values()) {
      audio.srcObject = null;
      audio.remove();
    }
    this.audioElements.clear();

    if (this.localAudioStream) {
      this.localAudioStream.getTracks().forEach((t) => t.stop());
      this.localAudioStream = null;
    }

    this.channelId = null;
    this.onScreenStreamsChanged();
  }

  setMuted(muted) {
    this.muted = muted;
    this.applyMuteState();
  }

  setDeafened(deafened) {
    this.deafened = deafened;
    this.applyMuteState();
    for (const [key, g] of this.peerGains.entries()) {
      const peerId = key.split(":")[0];
      g.gainNode.gain.value = deafened ? 0 : (this.getPeerVolume(peerId) / 100);
    }
  }

  setPushToTalk(enabled) {
    this.pttEnabled = Boolean(enabled);
    this.applyMuteState();
  }

  setPttActive(active) {
    this.pttActive = Boolean(active);
    this.applyMuteState();
  }

  applyMuteState() {
    if (!this.localAudioStream) return;
    let enabled = !this.muted && !this.deafened;
    if (this.pttEnabled && !this.pttActive) {
      enabled = false;
    }
    this.localAudioStream.getAudioTracks().forEach((t) => {
      t.enabled = enabled;
    });
  }

  getPeerVolume(peerId) {
    return this.peerVolumes.has(peerId) ? this.peerVolumes.get(peerId) : 100;
  }

  setPeerVolume(peerId, percent) {
    const clamped = Math.max(0, Math.min(200, Number(percent)));
    this.peerVolumes.set(peerId, clamped);
    let applied = false;
    for (const [key, g] of this.peerGains.entries()) {
      if (key === peerId || key.startsWith(`${peerId}:`)) {
        g.gainNode.gain.value = this.deafened ? 0 : clamped / 100;
        applied = true;
      }
    }
    if (!applied) {
      for (const [key, audio] of this.audioElements.entries()) {
        if (key === peerId || key.startsWith(`${peerId}:`)) {
          audio.volume = Math.min(1, clamped / 100);
        }
      }
    }
  }

  async startScreenShare(presetKey = "720p30") {
    if (!this.channelId) return false;
    this.screenQuality = SCREEN_QUALITY_PRESETS[presetKey] ? presetKey : "720p30";
    const preset = SCREEN_QUALITY_PRESETS[this.screenQuality];

    if (this.localScreenStream) {
      await this.stopScreenShare(true);
    }

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      },
      audio: true,
    });
    this.localScreenStream = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      if ("contentHint" in videoTrack) {
        videoTrack.contentHint = preset.frameRate >= 60 ? "motion" : "detail";
      }
      videoTrack.onended = () => {
        this.stopScreenShare(true);
      };
    }

    for (const [peerId, pc] of this.peers.entries()) {
      for (const track of stream.getTracks()) {
        const sender = pc.addTrack(track, stream);
        if (track.kind === "video") {
          await this._applyVideoBitrate(sender, preset.maxBitrate, preset.frameRate);
        }
      }
      await this._createAndSendOffer(peerId, pc);
    }

    this.onScreenStreamsChanged();
    return true;
  }

  async _applyVideoBitrate(sender, maxBitrate, frameRate = 30) {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = maxBitrate;
      params.encodings[0].maxFramerate = frameRate;
      params.degradationPreference = frameRate >= 60 ? "maintain-framerate" : "balanced";
      await sender.setParameters(params);
    } catch {
      // Some browsers restrict setParameters before negotiation completes
    }
  }

  async stopScreenShare(renegotiate = true) {
    if (!this.localScreenStream) return;
    const tracks = this.localScreenStream.getTracks();

    for (const [peerId, pc] of this.peers.entries()) {
      const senders = pc.getSenders();
      for (const sender of senders) {
        if (sender.track && tracks.includes(sender.track)) {
          pc.removeTrack(sender);
        }
      }
      if (renegotiate) {
        await this._createAndSendOffer(peerId, pc);
      }
    }

    tracks.forEach((t) => t.stop());
    this.localScreenStream = null;
    this.onScreenStreamsChanged();
  }

  async startCamera() {
    if (!this.channelId) return false;
    if (this.localCameraStream) return true;
    const videoConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    };
    if (this.videoDeviceId) {
      videoConstraints.deviceId = { exact: this.videoDeviceId };
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });
    this.localCameraStream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.onended = () => this.stopCamera(true);
    }
    for (const [peerId, pc] of this.peers.entries()) {
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
      await this._createAndSendOffer(peerId, pc);
    }
    this.onScreenStreamsChanged();
    return true;
  }

  async stopCamera(renegotiate = true) {
    if (!this.localCameraStream) return;
    const tracks = this.localCameraStream.getTracks();
    for (const [peerId, pc] of this.peers.entries()) {
      for (const sender of pc.getSenders()) {
        if (sender.track && tracks.includes(sender.track)) {
          pc.removeTrack(sender);
        }
      }
      if (renegotiate) {
        await this._createAndSendOffer(peerId, pc);
      }
    }
    tracks.forEach((t) => t.stop());
    this.localCameraStream = null;
    this.onScreenStreamsChanged();
  }

  syncParticipants(participants) {
    if (!this.channelId) return;
    const activeIds = new Set(participants.map((p) => p.user_id));

    for (const peerId of Array.from(this.peers.keys())) {
      if (!activeIds.has(peerId)) {
        this._removePeer(peerId);
      }
    }

    for (const p of participants) {
      if (p.user_id === this.myUserId) continue;
      if (!this.peers.has(p.user_id) && this.myUserId < p.user_id) {
        const pc = this._getOrCreatePeer(p.user_id);
        this._createAndSendOffer(p.user_id, pc);
      }
    }
  }

  async _flushPendingIce(peerId, pc) {
    const queued = this._pendingIce.get(peerId);
    if (!queued || !queued.length) return;
    this._pendingIce.delete(peerId);
    for (const cand of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // Ignore stale candidate
      }
    }
  }

  async handleSignal({ from_user_id, signal_type, data }) {
    if (!this.channelId) return;
    const pc = this._getOrCreatePeer(from_user_id);

    if (signal_type === "offer") {
      const polite = String(this.myUserId) > String(from_user_id);
      if (pc.signalingState !== "stable") {
        if (!polite) return;
        await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
      }
      await pc.setRemoteDescription(new RTCSessionDescription(data));
      await this._flushPendingIce(from_user_id, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal(from_user_id, "answer", pc.localDescription);
    } else if (signal_type === "answer") {
      if (pc.signalingState === "have-local-offer") {
        await pc.setRemoteDescription(new RTCSessionDescription(data));
        await this._flushPendingIce(from_user_id, pc);
      }
    } else if (signal_type === "ice" && data) {
      if (!pc.remoteDescription || !pc.remoteDescription.type) {
        const list = this._pendingIce.get(from_user_id) || [];
        list.push(data);
        this._pendingIce.set(from_user_id, list);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(data));
      } catch (err) {
        console.warn("ICE error:", err);
      }
    }
  }

  getScreenStreams() {
    const list = [];
    if (this.localScreenStream) {
      list.push({ userId: this.myUserId, stream: this.localScreenStream, isLocal: true, kind: "screen" });
    }
    if (this.localCameraStream) {
      list.push({ userId: this.myUserId, stream: this.localCameraStream, isLocal: true, kind: "camera" });
    }
    for (const [peerId, stream] of this.remoteStreams.entries()) {
      if (stream.getVideoTracks().some((t) => t.readyState === "live")) {
        list.push({ userId: peerId, stream, isLocal: false, kind: "video" });
      }
    }
    return list;
  }

  _getOrCreatePeer(peerId) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: this.iceServers, iceCandidatePoolSize: 2 });
    this.peers.set(peerId, pc);

    if (this.localAudioStream) {
      this.localAudioStream.getTracks().forEach((t) => pc.addTrack(t, this.localAudioStream));
    }
    if (this.localScreenStream) {
      const preset = SCREEN_QUALITY_PRESETS[this.screenQuality];
      for (const t of this.localScreenStream.getTracks()) {
        const sender = pc.addTrack(t, this.localScreenStream);
        if (t.kind === "video" && preset) {
          this._applyVideoBitrate(sender, preset.maxBitrate);
        }
      }
    }

    if (this.localCameraStream) {
      this.localCameraStream.getTracks().forEach((t) => pc.addTrack(t, this.localCameraStream));
    }
    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal(peerId, "ice", ev.candidate);
      }
    };

    pc.ontrack = (ev) => {
      const stream = ev.streams[0] || new MediaStream([ev.track]);
      this.remoteStreams.set(peerId, stream);

      if (ev.track.kind === "audio") {
        const audioKey = `${peerId}:${stream.id}`;
        this._attachRemoteAudio(peerId, audioKey, stream);
        ev.track.onended = () => {
          this._detachRemoteAudio(audioKey);
          this.onScreenStreamsChanged();
        };
      } else {
        ev.track.onended = () => {
          this.onScreenStreamsChanged();
        };
      }
      stream.onremovetrack = () => {
        this.onScreenStreamsChanged();
      };
      this.onScreenStreamsChanged();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        if (String(this.myUserId) < String(peerId) && !pc._restartedIce) {
          pc._restartedIce = true;
          try {
            pc.restartIce();
            this._createAndSendOffer(peerId, pc);
            return;
          } catch {
            // Fall through to removal
          }
        }
        this._removePeer(peerId);
      } else if (pc.connectionState === "closed") {
        this._removePeer(peerId);
      }
    };

    return pc;
  }

  _detachRemoteAudio(audioKey) {
    const g = this.peerGains.get(audioKey);
    if (g) {
      try {
        g.source.disconnect();
        g.gainNode.disconnect();
      } catch {
        // Ignore
      }
      this.peerGains.delete(audioKey);
    }
    const audio = this.audioElements.get(audioKey);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      this.audioElements.delete(audioKey);
    }
  }

  _attachRemoteAudio(peerId, audioKey, stream) {
    let audio = this.audioElements.get(audioKey);
    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.playsInline = true;
      document.getElementById("rtc-audio-container").appendChild(audio);
      this.audioElements.set(audioKey, audio);
      if (typeof audio.setSinkId === "function" && this.outputDeviceId) {
        audio.setSinkId(this.outputDeviceId).catch(() => {});
      }
    }
    // Always bind srcObject + play so Chromium pumps the WebRTC jitter buffer
    audio.srcObject = stream;
    audio.play().catch(() => {});

    // Use a single shared Web Audio GainNode to allow 0%-200% per-user volume
    try {
      if (!this.peerGains.has(audioKey)) {
        if (!this._sharedOutCtx) {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          this._sharedOutCtx = new AudioCtx();
          if (typeof this._sharedOutCtx.setSinkId === "function" && this.outputDeviceId) {
            this._sharedOutCtx.setSinkId(this.outputDeviceId).catch(() => {});
          }
        }
        if (this._sharedOutCtx.state === "suspended") {
          this._sharedOutCtx.resume().catch(() => {});
        }
        const source = this._sharedOutCtx.createMediaStreamSource(stream);
        const gainNode = this._sharedOutCtx.createGain();
        gainNode.gain.value = this.deafened ? 0 : this.getPeerVolume(peerId) / 100;
        source.connect(gainNode);
        gainNode.connect(this._sharedOutCtx.destination);
        this.peerGains.set(audioKey, { ctx: this._sharedOutCtx, source, gainNode });
        audio.muted = true; // Output handled by GainNode
      }
    } catch {
      audio.muted = this.deafened;
    }
  }

  async _createAndSendOffer(peerId, pc) {
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal(peerId, "offer", pc.localDescription);
    } catch (err) {
      console.error("Failed to create WebRTC offer:", err);
    }
  }

  _removePeer(peerId) {
    const pc = this.peers.get(peerId);
    if (pc) pc.close();
    this.peers.delete(peerId);
    this.remoteStreams.delete(peerId);
    for (const key of Array.from(this.peerGains.keys())) {
      if (key === peerId || key.startsWith(`${peerId}:`)) {
        this._detachRemoteAudio(key);
      }
    }
    for (const key of Array.from(this.audioElements.keys())) {
      if (key === peerId || key.startsWith(`${peerId}:`)) {
        this._detachRemoteAudio(key);
      }
    }
    this._pendingIce.delete(peerId);
    this.onScreenStreamsChanged();
  }

  _startVoiceActivityDetection() {
    if (!this.localAudioStream) return;
    try {
      this._audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const source = this._audioCtx.createMediaStreamSource(this.localAudioStream);
      const analyser = this._audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      this._vadTimer = setInterval(() => {
        const blocked = this.muted || this.deafened || (this.pttEnabled && !this.pttActive);
        if (blocked) {
          if (this._lastSpeaking) {
            this._lastSpeaking = false;
            this.onSpeakingChanged(false);
          }
          return;
        }
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = sum / data.length;
        const speaking = avg > 18;
        if (speaking !== this._lastSpeaking) {
          this._lastSpeaking = speaking;
          this.onSpeakingChanged(speaking);
        }
      }, 150);
    } catch {
      // Ignore if AudioContext cannot start
    }
  }

  _stopVoiceActivityDetection() {
    if (this._vadTimer) {
      clearInterval(this._vadTimer);
      this._vadTimer = null;
    }
    if (this._audioCtx) {
      this._audioCtx.close().catch(() => {});
      this._audioCtx = null;
    }
    this._lastSpeaking = false;
  }
}

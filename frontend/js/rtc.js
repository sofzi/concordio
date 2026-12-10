/** WebRTC voice call & screen-sharing manager for Concordio. */

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

export class RtcManager {
  constructor({ onScreenStreamsChanged, onSpeakingChanged, sendSignal }) {
    this.onScreenStreamsChanged = onScreenStreamsChanged;
    this.onSpeakingChanged = onSpeakingChanged;
    this.sendSignal = sendSignal;

    this.myUserId = null;
    this.channelId = null;
    this.localAudioStream = null;
    this.localScreenStream = null;
    this.muted = false;
    this.deafened = false;

    // peerId -> RTCPeerConnection
    this.peers = new Map();
    // peerId -> MediaStream (remote audio/video)
    this.remoteStreams = new Map();
    // peerId -> HTMLAudioElement
    this.audioElements = new Map();

    this._audioCtx = null;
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

    if (!this.localAudioStream) {
      try {
        this.localAudioStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        this.applyMuteState();
        this._startVoiceActivityDetection();
      } catch (err) {
        console.warn("Microfone indisponível, entrando apenas para ouvir:", err);
      }
    }
  }

  leaveChannel() {
    this._stopVoiceActivityDetection();
    this.stopScreenShare(false);

    for (const pc of this.peers.values()) {
      pc.close();
    }
    this.peers.clear();
    this.remoteStreams.clear();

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
    for (const audio of this.audioElements.values()) {
      audio.muted = deafened;
    }
  }

  applyMuteState() {
    if (!this.localAudioStream) return;
    const enabled = !this.muted && !this.deafened;
    this.localAudioStream.getAudioTracks().forEach((t) => {
      t.enabled = enabled;
    });
  }

  async startScreenShare() {
    if (!this.channelId) return false;
    if (this.localScreenStream) return true;

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: true,
    });
    this.localScreenStream = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.onended = () => {
        this.stopScreenShare(true);
      };
    }

    // Add screen tracks to all active peer connections and renegotiate
    for (const [peerId, pc] of this.peers.entries()) {
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      await this._createAndSendOffer(peerId, pc);
    }

    this.onScreenStreamsChanged();
    return true;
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

  syncParticipants(participants) {
    if (!this.channelId) return;
    const activeIds = new Set(participants.map((p) => p.user_id));

    // Close peers that left
    for (const peerId of Array.from(this.peers.keys())) {
      if (!activeIds.has(peerId)) {
        this._removePeer(peerId);
      }
    }

    // Connect to peers we don't have yet (deterministic initiator: smaller user_id)
    for (const p of participants) {
      if (p.user_id === this.myUserId) continue;
      if (!this.peers.has(p.user_id) && this.myUserId < p.user_id) {
        const pc = this._getOrCreatePeer(p.user_id);
        this._createAndSendOffer(p.user_id, pc);
      }
    }
  }

  async handleSignal({ from_user_id, signal_type, data }) {
    if (!this.channelId) return;
    const pc = this._getOrCreatePeer(from_user_id);

    if (signal_type === "offer") {
      await pc.setRemoteDescription(new RTCSessionDescription(data));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal(from_user_id, "answer", pc.localDescription);
    } else if (signal_type === "answer") {
      await pc.setRemoteDescription(new RTCSessionDescription(data));
    } else if (signal_type === "ice" && data) {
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
      list.push({ userId: this.myUserId, stream: this.localScreenStream, isLocal: true });
    }
    for (const [peerId, stream] of this.remoteStreams.entries()) {
      if (stream.getVideoTracks().length > 0) {
        list.push({ userId: peerId, stream, isLocal: false });
      }
    }
    return list;
  }

  _getOrCreatePeer(peerId) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers.set(peerId, pc);

    if (this.localAudioStream) {
      this.localAudioStream.getTracks().forEach((t) => pc.addTrack(t, this.localAudioStream));
    }
    if (this.localScreenStream) {
      this.localScreenStream.getTracks().forEach((t) => pc.addTrack(t, this.localScreenStream));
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
        let audio = this.audioElements.get(peerId);
        if (!audio) {
          audio = document.createElement("audio");
          audio.autoplay = true;
          audio.playsInline = true;
          document.getElementById("rtc-audio-container").appendChild(audio);
          this.audioElements.set(peerId, audio);
        }
        audio.srcObject = stream;
        audio.muted = this.deafened;
      }

      ev.track.onended = () => {
        this.onScreenStreamsChanged();
      };
      this.onScreenStreamsChanged();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this._removePeer(peerId);
      }
    };

    return pc;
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
    const audio = this.audioElements.get(peerId);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      this.audioElements.delete(peerId);
    }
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
        if (this.muted || this.deafened) {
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

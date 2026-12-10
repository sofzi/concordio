/** Lightweight synthesized sound effects (Discord-style) using Web Audio API. */

let ctx = null;

function getCtx() {
  if (!ctx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) ctx = new AudioCtx();
  }
  if (ctx && ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  return ctx;
}

function playTone(freq, duration, startOffset = 0, type = "sine", volume = 0.08) {
  const c = getCtx();
  if (!c) return;
  const now = c.currentTime + startOffset;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  gain.gain.setValueAtTime(0.001, now);
  gain.gain.exponentialRampToValueAtTime(volume, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
  osc.connect(gain);
  gain.connect(c.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export const sounds = {
  join() {
    playTone(523.25, 0.11, 0, "triangle", 0.09);
    playTone(659.25, 0.14, 0.08, "triangle", 0.09);
  },
  leave() {
    playTone(523.25, 0.1, 0, "triangle", 0.08);
    playTone(392.0, 0.16, 0.08, "triangle", 0.08);
  },
  mute() {
    playTone(330, 0.08, 0, "sine", 0.06);
    playTone(260, 0.09, 0.06, "sine", 0.06);
  },
  unmute() {
    playTone(330, 0.08, 0, "sine", 0.06);
    playTone(440, 0.1, 0.06, "sine", 0.06);
  },
  message() {
    playTone(784, 0.07, 0, "sine", 0.05);
  },
  ring() {
    playTone(659.25, 0.18, 0, "sine", 0.09);
    playTone(783.99, 0.18, 0.2, "sine", 0.09);
  },
};

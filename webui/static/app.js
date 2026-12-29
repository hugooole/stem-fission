/* Stem Fission Studio — Multi-Track Web Audio Engine & UI */

const STEM_META = {
  vocals: { color: "#a855f7", label: "Vocals", icon: "🎤" },
  drums:  { color: "#f97316", label: "Drums",  icon: "🥁" },
  bass:   { color: "#06b6d4", label: "Bass",   icon: "🎸" },
  other:  { color: "#10b981", label: "Other",  icon: "🎹" },
  reverb: { color: "#ec4899", label: "Reverb", icon: "✨" },
};

const state = {
  tracks: [],
  currentTrack: null,
  peaks: {},
  stems: {}, // stemName -> { gain, pan, muted, solo, buffer, sourceNode, gainNode, panNode, canvas, waveWrap, laneEl, playheadEl, loopEl }
  audioCtx: null,
  masterGainNode: null,
  analyserL: null,
  analyserR: null,
  isPlaying: false,
  isAudioLoaded: false,
  duration: 0,
  playbackOffset: 0, // seconds in track time
  startedAtCtxTime: 0,
  playbackRate: 1.0,
  masterVolume: 1.0,
  loopEnabled: false,
  loopStart: null, // seconds
  loopEnd: null,   // seconds
  rafId: null,
  selectedFile: null,
  activeJobPoll: null,
};

// DOM Elements
const $ = (id) => document.getElementById(id);
const trackSelect = $("trackSelect");
const btnDeleteTrack = $("btnDeleteTrack");
const gpuBadge = $("gpuBadge");
const gpuBadgeText = $("gpuBadgeText");
const emptyState = $("emptyState");
const studioView = $("studioView");
const trackTitle = $("trackTitle");
const badgeModel = $("badgeModel");
const badgeQuality = $("badgeQuality");
const badgeFormat = $("badgeFormat");
const audioLoadStatus = $("audioLoadStatus");
const stemsContainer = $("stemsContainer");
const timelineRuler = $("timelineRuler");
const timelineRulerWrap = $("timelineRulerWrap");
const playheadRuler = $("playheadRuler");
const loopOverlayRuler = $("loopOverlayRuler");

const btnPlayPause = $("btnPlayPause");
const iconPlay = $("iconPlay");
const iconPause = $("iconPause");
const btnRestart = $("btnRestart");
const btnSkipBack = $("btnSkipBack");
const btnSkipFwd = $("btnSkipFwd");
const btnLoopToggle = $("btnLoopToggle");
const btnClearLoop = $("btnClearLoop");
const timeCurrent = $("timeCurrent");
const timeTotal = $("timeTotal");
const loopBadge = $("loopBadge");
const speedSelect = $("speedSelect");
const masterVolume = $("masterVolume");
const masterVal = $("masterVal");
const vuMeter = $("vuMeter");

const exportDropdown = $("exportDropdown");
const btnExportMenu = $("btnExportMenu");
const exportMenu = $("exportMenu");

const uploadModal = $("uploadModal");
const btnOpenUpload = $("btnOpenUpload");
const btnEmptyUpload = $("btnEmptyUpload");
const btnCloseUpload = $("btnCloseUpload");
const btnCancelUpload = $("btnCancelUpload");
const btnStartSplit = $("btnStartSplit");
const dropZone = $("dropZone");
const fileInput = $("fileInput");
const dropLabel = $("dropLabel");
const dropFileMeta = $("dropFileMeta");
const jobProgressPanel = $("jobProgressPanel");
const jobStageText = $("jobStageText");
const jobPercentText = $("jobPercentText");
const jobProgressBar = $("jobProgressBar");
const jobElapsedText = $("jobElapsedText");
const jobHintText = $("jobHintText");
const toastEl = $("toast");

let toastTimer = null;
function showToast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle("error", isError);
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 3400);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const d = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${d}`;
}

function fmtBytes(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ============================================================================
// Audio Engine (Web Audio API)
// ============================================================================

function ensureAudioCtx() {
  if (!state.audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new Ctx();
    state.masterGainNode = state.audioCtx.createGain();
    state.masterGainNode.gain.value = state.masterVolume;

    const splitter = state.audioCtx.createChannelSplitter(2);
    state.analyserL = state.audioCtx.createAnalyser();
    state.analyserR = state.audioCtx.createAnalyser();
    state.analyserL.fftSize = 256;
    state.analyserR.fftSize = 256;

    state.masterGainNode.connect(state.audioCtx.destination);
    state.masterGainNode.connect(splitter);
    splitter.connect(state.analyserL, 0);
    splitter.connect(state.analyserR, 1);
  }
  if (state.audioCtx.state === "suspended") {
    state.audioCtx.resume();
  }
}

function getEffectiveGain(stemName) {
  const s = state.stems[stemName];
  if (!s) return 0;
  const anySolo = Object.values(state.stems).some((x) => x.solo);
  if (anySolo) {
    return s.solo && !s.muted ? s.gain : 0;
  }
  return s.muted ? 0 : s.gain;
}

function applyAllMixerGains() {
  const now = state.audioCtx ? state.audioCtx.currentTime : 0;
  const anySolo = Object.values(state.stems).some((x) => x.solo);

  for (const [name, s] of Object.entries(state.stems)) {
    const eff = getEffectiveGain(name);
    if (s.gainNode && state.audioCtx) {
      s.gainNode.gain.setTargetAtTime(eff, now, 0.015);
    }
    if (s.panNode && state.audioCtx) {
      s.panNode.pan.setTargetAtTime(s.pan, now, 0.015);
    }
    if (s.laneEl) {
      const visuallyMuted = s.muted || (anySolo && !s.solo) || s.gain <= 0.001;
      s.laneEl.classList.toggle("is-muted", visuallyMuted);
    }
  }
}

function getCurrentTime() {
  if (!state.isPlaying || !state.audioCtx) {
    return state.playbackOffset;
  }
  const elapsed = (state.audioCtx.currentTime - state.startedAtCtxTime) * state.playbackRate;
  let t = state.playbackOffset + elapsed;
  if (state.loopEnabled && state.loopStart !== null && state.loopEnd !== null && state.loopEnd > state.loopStart + 0.1) {
    const span = state.loopEnd - state.loopStart;
    if (t >= state.loopEnd) {
      t = state.loopStart + ((t - state.loopStart) % span);
    }
  }
  return Math.min(Math.max(0, t), state.duration || 0);
}

function stopSources() {
  for (const s of Object.values(state.stems)) {
    if (s.sourceNode) {
      try {
        s.sourceNode.onended = null;
        s.sourceNode.stop();
        s.sourceNode.disconnect();
      } catch (_) {}
      s.sourceNode = null;
    }
  }
}

function startPlayback(fromOffset = state.playbackOffset) {
  if (!state.isAudioLoaded) {
    showToast("Still loading audio stems, please wait a moment...");
    return;
  }
  ensureAudioCtx();
  stopSources();

  let offset = Math.max(0, Math.min(fromOffset, Math.max(0, state.duration - 0.05)));
  const hasLoop = state.loopEnabled && state.loopStart !== null && state.loopEnd !== null && state.loopEnd > state.loopStart + 0.1;
  if (hasLoop && (offset < state.loopStart || offset >= state.loopEnd)) {
    offset = state.loopStart;
  }

  const startAt = state.audioCtx.currentTime + 0.025;
  state.playbackOffset = offset;
  state.startedAtCtxTime = startAt;
  state.isPlaying = true;

  let attachedEnded = false;
  for (const [name, s] of Object.entries(state.stems)) {
    if (!s.buffer) continue;
    const src = state.audioCtx.createBufferSource();
    src.buffer = s.buffer;
    src.playbackRate.value = state.playbackRate;
    if (hasLoop) {
      src.loop = true;
      src.loopStart = state.loopStart;
      src.loopEnd = state.loopEnd;
    }

    const gainNode = state.audioCtx.createGain();
    gainNode.gain.value = getEffectiveGain(name);

    const panNode = state.audioCtx.createStereoPanner();
    panNode.pan.value = s.pan;

    src.connect(gainNode);
    gainNode.connect(panNode);
    panNode.connect(state.masterGainNode);

    s.sourceNode = src;
    s.gainNode = gainNode;
    s.panNode = panNode;

    if (!attachedEnded && !hasLoop) {
      attachedEnded = true;
      src.onended = () => {
        if (state.isPlaying && getCurrentTime() >= state.duration - 0.15) {
          pausePlayback();
          state.playbackOffset = 0;
          updatePlayheads(0);
        }
      };
    }

    src.start(startAt, offset);
  }

  updateTransportIcons();
}

function pausePlayback() {
  if (state.isPlaying) {
    state.playbackOffset = getCurrentTime();
  }
  stopSources();
  state.isPlaying = false;
  updateTransportIcons();
}

function togglePlayPause() {
  if (state.isPlaying) {
    pausePlayback();
  } else {
    if (state.playbackOffset >= state.duration - 0.1) {
      state.playbackOffset = 0;
    }
    startPlayback(state.playbackOffset);
  }
}

function seekTo(seconds) {
  const clamped = Math.max(0, Math.min(seconds, state.duration || 0));
  state.playbackOffset = clamped;
  if (state.isPlaying) {
    startPlayback(clamped);
  } else {
    updatePlayheads(clamped);
  }
}

function updateTransportIcons() {
  iconPlay.classList.toggle("hidden", state.isPlaying);
  iconPause.classList.toggle("hidden", !state.isPlaying);
}

// ============================================================================
// Waveform & Timeline Rendering
// ============================================================================

function drawTimelineRuler() {
  const dpr = window.devicePixelRatio || 1;
  const rect = timelineRulerWrap.getBoundingClientRect();
  if (rect.width <= 0) return;
  timelineRuler.width = Math.floor(rect.width * dpr);
  timelineRuler.height = Math.floor(rect.height * dpr);
  const ctx = timelineRuler.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const dur = state.duration || 1;
  // Choose nice tick interval
  const targetTicks = Math.max(4, Math.floor(rect.width / 85));
  const rawStep = dur / targetTicks;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120];
  const majorStep = steps.find((s) => s >= rawStep) || 120;
  const minorStep = majorStep / 5;

  ctx.font = "500 10px ui-monospace, SFMono-Regular, monospace";
  ctx.textBaseline = "top";

  for (let t = 0; t <= dur; t += minorStep) {
    const x = (t / dur) * rect.width;
    const isMajor = Math.abs(t % majorStep) < 0.01 || Math.abs(majorStep - (t % majorStep)) < 0.01;
    ctx.strokeStyle = isMajor ? "rgba(148,163,184,0.45)" : "rgba(148,163,184,0.16)";
    ctx.beginPath();
    ctx.moveTo(x, isMajor ? 16 : 24);
    ctx.lineTo(x, rect.height);
    ctx.stroke();

    if (isMajor && x < rect.width - 36) {
      ctx.fillStyle = "rgba(148,163,184,0.85)";
      const m = Math.floor(t / 60);
      const s = Math.floor(t % 60);
      ctx.fillText(`${m}:${String(s).padStart(2, "0")}`, x + 4, 4);
    }
  }
}

function drawStemWaveform(stemName) {
  const s = state.stems[stemName];
  if (!s || !s.canvas) return;
  const peaks = state.peaks[stemName] || [];
  const dpr = window.devicePixelRatio || 1;
  const rect = s.waveWrap.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  s.canvas.width = Math.floor(rect.width * dpr);
  s.canvas.height = Math.floor(rect.height * dpr);
  const ctx = s.canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const midY = rect.height / 2;
  const color = (STEM_META[stemName] || { color: "#a855f7" }).color;

  // Centerline
  ctx.strokeStyle = "rgba(255,255,255,0.06)";
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(rect.width, midY);
  ctx.stroke();

  if (!peaks.length) return;

  const barCount = Math.min(peaks.length, Math.max(80, Math.floor(rect.width / 2.2)));
  const barW = rect.width / barCount;
  const gap = Math.max(0.6, barW * 0.28);
  const maxAmp = (rect.height / 2) * 0.86;

  const grad = ctx.createLinearGradient(0, 0, 0, rect.height);
  grad.addColorStop(0, color);
  grad.addColorStop(0.5, color);
  grad.addColorStop(1, color + "aa");
  ctx.fillStyle = grad;

  for (let i = 0; i < barCount; i++) {
    const pIdx = Math.floor((i / barCount) * peaks.length);
    const amp = Math.max(0.025, peaks[pIdx] || 0);
    const h = amp * maxAmp;
    const x = i * barW;
    ctx.fillRect(x, midY - h, Math.max(1, barW - gap), h * 2);
  }
}

function drawAllWaveforms() {
  drawTimelineRuler();
  for (const name of Object.keys(state.stems)) {
    drawStemWaveform(name);
  }
  updateLoopOverlays();
  updatePlayheads(getCurrentTime());
}

function updatePlayheads(t) {
  const frac = state.duration > 0 ? Math.min(1, Math.max(0, t / state.duration)) : 0;
  const pct = `${(frac * 100).toFixed(4)}%`;
  playheadRuler.style.left = pct;
  for (const s of Object.values(state.stems)) {
    if (s.playheadEl) s.playheadEl.style.left = pct;
  }
  timeCurrent.textContent = fmtTime(t);
}

function updateLoopOverlays() {
  const hasLoop = state.loopStart !== null && state.loopEnd !== null && state.loopEnd > state.loopStart + 0.1 && state.duration > 0;
  btnClearLoop.classList.toggle("hidden", !hasLoop);
  btnLoopToggle.classList.toggle("active", state.loopEnabled && hasLoop);
  loopBadge.classList.toggle("hidden", !hasLoop);

  if (hasLoop) {
    const leftPct = (state.loopStart / state.duration) * 100;
    const widthPct = ((state.loopEnd - state.loopStart) / state.duration) * 100;
    loopBadge.textContent = `Loop ${fmtTime(state.loopStart)} – ${fmtTime(state.loopEnd)}`;

    const apply = (el) => {
      if (!el) return;
      el.classList.remove("hidden");
      el.style.left = `${leftPct}%`;
      el.style.width = `${widthPct}%`;
      el.style.opacity = state.loopEnabled ? "1" : "0.35";
    };
    apply(loopOverlayRuler);
    for (const s of Object.values(state.stems)) apply(s.loopEl);
  } else {
    loopOverlayRuler.classList.add("hidden");
    for (const s of Object.values(state.stems)) {
      if (s.loopEl) s.loopEl.classList.add("hidden");
    }
  }
}

function drawVuMeter() {
  const ctx = vuMeter.getContext("2d");
  const w = vuMeter.width;
  const h = vuMeter.height;
  ctx.clearRect(0, 0, w, h);

  let lvlL = 0;
  let lvlR = 0;
  if (state.isPlaying && state.analyserL && state.analyserR) {
    const bufL = new Uint8Array(state.analyserL.fftSize);
    const bufR = new Uint8Array(state.analyserR.fftSize);
    state.analyserL.getByteTimeDomainData(bufL);
    state.analyserR.getByteTimeDomainData(bufR);
    let maxL = 0, maxR = 0;
    for (let i = 0; i < bufL.length; i++) {
      maxL = Math.max(maxL, Math.abs(bufL[i] - 128) / 128);
      maxR = Math.max(maxR, Math.abs(bufR[i] - 128) / 128);
    }
    lvlL = Math.min(1, maxL * 1.45);
    lvlR = Math.min(1, maxR * 1.45);
  }

  const drawBar = (y, level) => {
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fillRect(0, y, w, 8);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, "#10b981");
    grad.addColorStop(0.7, "#f59e0b");
    grad.addColorStop(1, "#ef4444");
    ctx.fillStyle = grad;
    ctx.fillRect(0, y, Math.round(w * level), 8);
  };
  drawBar(2, lvlL);
  drawBar(12, lvlR);
}

function animationLoop() {
  if (state.isPlaying) {
    updatePlayheads(getCurrentTime());
  }
  drawVuMeter();
  state.rafId = requestAnimationFrame(animationLoop);
}

// ============================================================================
// Track Loading & Lane Construction
// ============================================================================

function buildStemLanes(track) {
  stemsContainer.innerHTML = "";
  state.stems = {};

  for (const stemInfo of track.stems) {
    const name = stemInfo.name;
    const meta = STEM_META[name] || { color: "#8b5cf6", label: name, icon: "🎵" };

    const lane = document.createElement("div");
    lane.className = "stem-lane";
    lane.style.setProperty("--stem-color", meta.color);
    lane.innerHTML = `
      <div class="stem-controls">
        <div class="stem-header">
          <div class="stem-identity">
            <div class="stem-badge-icon">${meta.icon}</div>
            <span class="stem-name">${meta.label}</span>
          </div>
          <div class="stem-ms-btns">
            <button class="ms-btn mute" data-action="mute" title="Mute ${meta.label}">M</button>
            <button class="ms-btn solo" data-action="solo" title="Solo ${meta.label}">S</button>
            <a class="stem-dl-btn" href="/api/tracks/${encodeURIComponent(track.id)}/stems/${encodeURIComponent(name)}.wav" download title="Download lossless WAV (${fmtBytes(stemInfo.size_bytes)})">
              <svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14">
                <path d="M10.75 2.75a.75.75 0 00-1.5 0v8.614L6.295 8.235a.75.75 0 10-1.09 1.03l4.25 4.5a.75.75 0 001.09 0l4.25-4.5a.75.75 0 00-1.09-1.03l-2.955 3.129V2.75z"/>
                <path d="M3.5 12.75a.75.75 0 00-1.5 0v2.5A2.75 2.75 0 004.75 18h10.5A2.75 2.75 0 0018 15.25v-2.5a.75.75 0 00-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5z"/>
              </svg>
            </a>
          </div>
        </div>
        <div class="stem-sliders">
          <div class="slider-row">
            <span class="slider-lbl">Vol</span>
            <input type="range" class="fader vol-fader" min="0" max="1.5" step="0.01" value="1" />
            <span class="fader-val vol-val">100%</span>
          </div>
          <div class="slider-row">
            <span class="slider-lbl">Pan</span>
            <input type="range" class="fader pan-fader" min="-1" max="1" step="0.02" value="0" />
            <span class="fader-val pan-val">C</span>
          </div>
        </div>
      </div>
      <div class="stem-wave-wrap">
        <canvas class="stem-wave-canvas"></canvas>
        <div class="loop-overlay hidden"></div>
        <div class="playhead-line"></div>
      </div>
    `;

    const muteBtn = lane.querySelector('[data-action="mute"]');
    const soloBtn = lane.querySelector('[data-action="solo"]');
    const volFader = lane.querySelector(".vol-fader");
    const volVal = lane.querySelector(".vol-val");
    const panFader = lane.querySelector(".pan-fader");
    const panVal = lane.querySelector(".pan-val");
    const waveWrap = lane.querySelector(".stem-wave-wrap");
    const canvas = lane.querySelector(".stem-wave-canvas");
    const playheadEl = lane.querySelector(".playhead-line");
    const loopEl = lane.querySelector(".loop-overlay");

    const stemObj = {
      name,
      gain: 1.0,
      pan: 0.0,
      muted: false,
      solo: false,
      buffer: null,
      sourceNode: null,
      gainNode: null,
      panNode: null,
      laneEl: lane,
      muteBtn,
      soloBtn,
      volFader,
      volVal,
      panFader,
      panVal,
      waveWrap,
      canvas,
      playheadEl,
      loopEl,
    };
    state.stems[name] = stemObj;

    muteBtn.addEventListener("click", () => {
      stemObj.muted = !stemObj.muted;
      if (stemObj.muted) stemObj.solo = false;
      syncStemButtons();
      applyAllMixerGains();
      clearActivePreset();
    });

    soloBtn.addEventListener("click", () => {
      stemObj.solo = !stemObj.solo;
      if (stemObj.solo) stemObj.muted = false;
      syncStemButtons();
      applyAllMixerGains();
      clearActivePreset();
    });

    volFader.addEventListener("input", () => {
      stemObj.gain = parseFloat(volFader.value);
      volVal.textContent = `${Math.round(stemObj.gain * 100)}%`;
      applyAllMixerGains();
      clearActivePreset();
    });

    panFader.addEventListener("input", () => {
      stemObj.pan = parseFloat(panFader.value);
      panVal.textContent = fmtPan(stemObj.pan);
      applyAllMixerGains();
    });

    // Double-click pan to reset to Center
    panFader.addEventListener("dblclick", () => {
      stemObj.pan = 0;
      panFader.value = "0";
      panVal.textContent = "C";
      applyAllMixerGains();
    });

    // Click waveform to seek
    waveWrap.addEventListener("click", (e) => {
      const rect = waveWrap.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      seekTo(frac * state.duration);
    });

    stemsContainer.appendChild(lane);
  }
}

function fmtPan(v) {
  if (Math.abs(v) < 0.04) return "C";
  return v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`;
}

function syncStemButtons() {
  for (const s of Object.values(state.stems)) {
    s.muteBtn.classList.toggle("active", s.muted);
    s.soloBtn.classList.toggle("active", s.solo);
    s.volFader.value = String(s.gain);
    s.volVal.textContent = `${Math.round(s.gain * 100)}%`;
    s.panFader.value = String(s.pan);
    s.panVal.textContent = fmtPan(s.pan);
  }
}

function clearActivePreset() {
  document.querySelectorAll(".preset-btn").forEach((b) => b.classList.remove("active"));
}

function applyPreset(preset) {
  for (const [name, s] of Object.entries(state.stems)) {
    s.muted = false;
    s.solo = false;
    if (preset === "reset" || preset === "full") {
      s.gain = 1.0;
      if (preset === "reset") s.pan = 0.0;
    } else if (preset === "vocals") {
      s.solo = name === "vocals";
    } else if (preset === "instrumental") {
      s.muted = name === "vocals";
    } else if (preset === "drums") {
      s.solo = name === "drums";
    } else if (preset === "drumless") {
      s.muted = name === "drums";
    } else if (preset === "bass") {
      s.solo = name === "bass";
    }
  }
  syncStemButtons();
  applyAllMixerGains();
  document.querySelectorAll(".preset-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.preset === (preset === "reset" ? "full" : preset));
  });
}

async function selectTrack(trackId) {
  pausePlayback();
  const track = state.tracks.find((t) => t.id === trackId);
  if (!track) return;

  state.currentTrack = track;
  state.isAudioLoaded = false;
  state.playbackOffset = 0;
  state.duration = track.duration || 0;
  state.loopEnabled = false;
  state.loopStart = null;
  state.loopEnd = null;

  trackSelect.value = track.id;
  trackTitle.textContent = track.name;
  badgeModel.textContent = track.model;
  badgeQuality.textContent = track.quality;
  badgeFormat.textContent = `${(track.sample_rate / 1000).toFixed(1)} kHz · ${track.channels === 2 ? "Stereo" : "Mono"}`;
  timeTotal.textContent = fmtTime(state.duration);
  timeCurrent.textContent = fmtTime(0);

  emptyState.classList.add("hidden");
  studioView.classList.remove("hidden");
  buildStemLanes(track);
  applyPreset("full");

  audioLoadStatus.textContent = "Generating waveforms...";
  audioLoadStatus.classList.remove("hidden");

  try {
    // 1. Load precomputed waveform peaks (fast!)
    const peaksResp = await fetch(`/api/tracks/${encodeURIComponent(track.id)}/peaks`);
    if (peaksResp.ok) {
      state.peaks = await peaksResp.json();
      drawAllWaveforms();
    }

    // 2. Decode lightweight MP3 previews in parallel for instant multi-track playback
    audioLoadStatus.textContent = "Loading stems for playback...";
    ensureAudioCtx();
    let loaded = 0;
    const total = track.stems.length;

    await Promise.all(
      track.stems.map(async (st) => {
        const res = await fetch(`/api/tracks/${encodeURIComponent(track.id)}/preview/${encodeURIComponent(st.name)}`);
        if (!res.ok) throw new Error(`Failed loading ${st.name}`);
        const arr = await res.arrayBuffer();
        const audioBuf = await state.audioCtx.decodeAudioData(arr);
        if (state.currentTrack?.id === track.id && state.stems[st.name]) {
          state.stems[st.name].buffer = audioBuf;
          if (!state.duration || audioBuf.duration > state.duration) {
            state.duration = audioBuf.duration;
            timeTotal.textContent = fmtTime(state.duration);
          }
          loaded++;
          audioLoadStatus.textContent = `Loaded ${loaded}/${total} stems...`;
        }
      })
    );

    if (state.currentTrack?.id === track.id) {
      state.isAudioLoaded = true;
      audioLoadStatus.classList.add("hidden");
      drawAllWaveforms();
    }
  } catch (err) {
    console.error(err);
    audioLoadStatus.textContent = "Failed to load audio";
    showToast(`Error loading stems: ${err.message}`, true);
  }
}

async function refreshTracks(preferredId = null) {
  const res = await fetch("/api/tracks");
  state.tracks = await res.json();
  trackSelect.innerHTML = "";

  if (!state.tracks.length) {
    emptyState.classList.remove("hidden");
    studioView.classList.add("hidden");
    btnDeleteTrack.disabled = true;
    return;
  }

  btnDeleteTrack.disabled = false;
  for (const t of state.tracks) {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = `${t.name} (${t.stems.length} stems · ${fmtTime(t.duration)})`;
    trackSelect.appendChild(opt);
  }

  const target = preferredId && state.tracks.some((t) => t.id === preferredId)
    ? preferredId
    : state.tracks[0].id;
  await selectTrack(target);
}

async function loadSystemInfo() {
  try {
    const res = await fetch("/api/info");
    const info = await res.json();
    gpuBadge.classList.toggle("cpu", !info.cuda_available);
    gpuBadgeText.textContent = info.cuda_available ? info.device_name : "CPU Mode";

    for (const m of info.models) {
      const tag = document.querySelector(`[data-model-tag="${m.id}"]`);
      if (tag && m.downloaded) {
        tag.textContent = `${tag.textContent} · Ready`;
      }
    }
  } catch (e) {
    gpuBadgeText.textContent = "Offline";
  }
}

// ============================================================================
// Timeline Drag-to-Loop Interaction
// ============================================================================

let isDraggingLoop = false;
let dragAnchorSec = 0;

timelineRulerWrap.addEventListener("mousedown", (e) => {
  if (!state.duration) return;
  const rect = timelineRulerWrap.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  dragAnchorSec = frac * state.duration;
  isDraggingLoop = true;
});

window.addEventListener("mousemove", (e) => {
  if (!isDraggingLoop || !state.duration) return;
  const rect = timelineRulerWrap.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  const curSec = frac * state.duration;
  if (Math.abs(curSec - dragAnchorSec) > 0.35) {
    state.loopStart = Math.min(dragAnchorSec, curSec);
    state.loopEnd = Math.max(dragAnchorSec, curSec);
    state.loopEnabled = true;
    updateLoopOverlays();
  }
});

window.addEventListener("mouseup", (e) => {
  if (!isDraggingLoop) return;
  isDraggingLoop = false;
  const rect = timelineRulerWrap.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  const curSec = frac * state.duration;
  if (Math.abs(curSec - dragAnchorSec) <= 0.35) {
    // Simple click on ruler -> seek
    seekTo(curSec);
  } else if (state.isPlaying) {
    startPlayback(state.loopStart);
  }
});

// ============================================================================
// Upload & Separation Modal
// ============================================================================

function openUploadModal() {
  state.selectedFile = null;
  fileInput.value = "";
  dropLabel.innerHTML = 'Drag &amp; drop an audio file here, or <span class="link">browse</span>';
  dropFileMeta.classList.add("hidden");
  jobProgressPanel.classList.add("hidden");
  btnStartSplit.disabled = true;
  btnStartSplit.textContent = "Start Stem Separation";
  uploadModal.classList.remove("hidden");
}

function closeUploadModal() {
  if (state.activeJobPoll) return; // Keep open while actively splitting
  uploadModal.classList.add("hidden");
}

function handleChosenFile(file) {
  if (!file) return;
  state.selectedFile = file;
  dropLabel.textContent = file.name;
  dropFileMeta.textContent = `${fmtBytes(file.size)} · Ready to separate`;
  dropFileMeta.classList.remove("hidden");
  btnStartSplit.disabled = false;
}

dropZone.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => handleChosenFile(fileInput.files[0]));
dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragover");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  if (e.dataTransfer.files.length) handleChosenFile(e.dataTransfer.files[0]);
});

document.querySelectorAll('input[name="model"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    document.querySelectorAll(".model-card").forEach((c) => c.classList.remove("selected"));
    radio.closest(".model-card").classList.add("selected");
    // Auto-select recommended quality
    const recQ = radio.value === "v1-Small" ? "medium" : "highest";
    const qRadio = document.querySelector(`input[name="quality"][value="${recQ}"]`);
    if (qRadio) {
      qRadio.checked = true;
      document.querySelectorAll(".q-pill").forEach((p) => p.classList.remove("selected"));
      qRadio.closest(".q-pill").classList.add("selected");
    }
  });
});

document.querySelectorAll('input[name="quality"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    document.querySelectorAll(".q-pill").forEach((p) => p.classList.remove("selected"));
    radio.closest(".q-pill").classList.add("selected");
  });
});

btnStartSplit.addEventListener("click", async () => {
  if (!state.selectedFile) return;
  const model = document.querySelector('input[name="model"]:checked').value;
  const quality = document.querySelector('input[name="quality"]:checked').value;

  const form = new FormData();
  form.append("file", state.selectedFile);
  form.append("model", model);
  form.append("quality", quality);

  btnStartSplit.disabled = true;
  btnStartSplit.textContent = "Separating...";
  btnCancelUpload.disabled = true;
  jobProgressPanel.classList.remove("hidden");
  jobStageText.textContent = "Uploading audio...";
  jobPercentText.textContent = "2%";
  jobProgressBar.style.width = "2%";
  jobHintText.textContent = `${model} · ${quality}`;

  try {
    const res = await fetch("/api/separate", { method: "POST", body: form });
    if (!res.ok) throw new Error(await res.text());
    const job = await res.json();

    state.activeJobPoll = setInterval(async () => {
      try {
        const pollRes = await fetch(`/api/jobs/${job.job_id}`);
        const st = await pollRes.json();
        const pct = Math.round((st.progress || 0) * 100);
        jobStageText.textContent = st.stage;
        jobPercentText.textContent = `${pct}%`;
        jobProgressBar.style.width = `${pct}%`;
        jobElapsedText.textContent = `Elapsed: ${st.elapsed_s.toFixed(1)}s`;

        if (st.status === "done") {
          clearInterval(state.activeJobPoll);
          state.activeJobPoll = null;
          btnCancelUpload.disabled = false;
          uploadModal.classList.add("hidden");
          showToast(`Separated "${st.filename}" successfully!`);
          await refreshTracks(st.track_id);
        } else if (st.status === "error") {
          clearInterval(state.activeJobPoll);
          state.activeJobPoll = null;
          btnCancelUpload.disabled = false;
          btnStartSplit.disabled = false;
          btnStartSplit.textContent = "Retry Separation";
          showToast(st.error || "Separation failed", true);
        }
      } catch (e) {
        console.error(e);
      }
    }, 650);
  } catch (err) {
    btnCancelUpload.disabled = false;
    btnStartSplit.disabled = false;
    btnStartSplit.textContent = "Start Stem Separation";
    showToast(`Upload failed: ${err.message}`, true);
  }
});

// ============================================================================
// Export Mix / Download All
// ============================================================================

btnExportMenu.addEventListener("click", (e) => {
  e.stopPropagation();
  exportDropdown.classList.toggle("open");
});

window.addEventListener("click", () => exportDropdown.classList.remove("open"));

exportMenu.querySelectorAll(".dropdown-item").forEach((btn) => {
  btn.addEventListener("click", async () => {
    exportDropdown.classList.remove("open");
    if (!state.currentTrack) return;
    const mode = btn.dataset.export;
    const id = encodeURIComponent(state.currentTrack.id);

    if (mode === "zip") {
      window.location.href = `/api/tracks/${id}/download-all`;
      showToast("Downloading all lossless WAV stems (ZIP)...");
      return;
    }

    showToast(`Rendering custom ${mode.toUpperCase()} mix...`);
    const anySolo = Object.values(state.stems).some((x) => x.solo);
    const payload = {
      format: mode,
      master_gain: state.masterVolume,
      stems: {},
    };
    for (const [name, s] of Object.entries(state.stems)) {
      const effectivelyMuted = s.muted || (anySolo && !s.solo);
      payload.stems[name] = {
        gain: s.gain,
        muted: effectivelyMuted,
        pan: s.pan,
      };
    }

    try {
      const res = await fetch(`/api/tracks/${id}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: "Export failed" }));
        throw new Error(err.detail || "Export failed");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${state.currentTrack.id}_custom_mix.${mode}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Exported ${state.currentTrack.id}_custom_mix.${mode}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

// ============================================================================
// Wire Up Controls & Keyboard Shortcuts
// ============================================================================

btnPlayPause.addEventListener("click", togglePlayPause);
btnRestart.addEventListener("click", () => seekTo(0));
btnSkipBack.addEventListener("click", () => seekTo(getCurrentTime() - 5));
btnSkipFwd.addEventListener("click", () => seekTo(getCurrentTime() + 5));

btnLoopToggle.addEventListener("click", () => {
  if (state.loopStart === null || state.loopEnd === null) {
    // Set a handy 8-second loop around current playhead
    const cur = getCurrentTime();
    state.loopStart = cur;
    state.loopEnd = Math.min(state.duration, cur + 8);
    state.loopEnabled = true;
  } else {
    state.loopEnabled = !state.loopEnabled;
  }
  updateLoopOverlays();
  if (state.isPlaying) startPlayback(getCurrentTime());
});

btnClearLoop.addEventListener("click", () => {
  state.loopEnabled = false;
  state.loopStart = null;
  state.loopEnd = null;
  updateLoopOverlays();
  if (state.isPlaying) startPlayback(getCurrentTime());
});

speedSelect.addEventListener("change", () => {
  const cur = getCurrentTime();
  state.playbackRate = parseFloat(speedSelect.value);
  if (state.isPlaying) {
    startPlayback(cur);
  }
});

masterVolume.addEventListener("input", () => {
  state.masterVolume = parseFloat(masterVolume.value);
  masterVal.textContent = `${Math.round(state.masterVolume * 100)}%`;
  if (state.masterGainNode && state.audioCtx) {
    state.masterGainNode.gain.setTargetAtTime(state.masterVolume, state.audioCtx.currentTime, 0.015);
  }
});

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
});

trackSelect.addEventListener("change", () => selectTrack(trackSelect.value));

btnDeleteTrack.addEventListener("click", async () => {
  if (!state.currentTrack) return;
  if (!confirm(`Delete "${state.currentTrack.name}" and its separated stems?`)) return;
  const id = state.currentTrack.id;
  pausePlayback();
  await fetch(`/api/tracks/${encodeURIComponent(id)}`, { method: "DELETE" });
  showToast(`Deleted "${state.currentTrack.name}"`);
  await refreshTracks();
});

btnOpenUpload.addEventListener("click", openUploadModal);
btnEmptyUpload.addEventListener("click", openUploadModal);
btnCloseUpload.addEventListener("click", closeUploadModal);
btnCancelUpload.addEventListener("click", closeUploadModal);

window.addEventListener("keydown", (e) => {
  if (!uploadModal.classList.contains("hidden")) {
    if (e.key === "Escape") closeUploadModal();
    return;
  }
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  if (e.code === "Space") {
    e.preventDefault();
    togglePlayPause();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    seekTo(getCurrentTime() - 5);
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    seekTo(getCurrentTime() + 5);
  } else if (e.key === "0") {
    seekTo(0);
  } else if (e.key.toLowerCase() === "l") {
    btnLoopToggle.click();
  }
});

window.addEventListener("resize", () => {
  if (state.currentTrack) drawAllWaveforms();
});

// Boot
(async function init() {
  animationLoop();
  await Promise.all([loadSystemInfo(), refreshTracks()]);
})();

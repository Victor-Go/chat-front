/**
 * The audio of a call that has no direct path (protocol section 9b of the chat server, "When there is no direct path"): the microphone is cut into
 * pieces of 200 ms that go over the chat's WebSocket, and the other person's pieces are played here. The call flow sends and receives the frames.
 *
 * The codec is IMA ADPCM on 16 kHz mono (about 64 kbit/s): wideband speech, and simple enough to run in every browser (the live Opus encoder of
 * WebCodecs is missing from older ones, iOS Safari among them). Each piece carries its own starting state, so a lost one costs only itself.
 */

export const RELAY_RATE = 16_000;
/** The samples of one piece: 200 ms. Five frames a second for each person speaking, which the server's limit is set from. */
export const CHUNK_SAMPLES = 3200;
/** A piece quieter than this (root mean square, full scale 1) is silence. */
export const SILENCE_RMS = 0.006;
/** How many pieces are still sent after the voice stops (so that word endings are not cut). */
export const HANGOVER_CHUNKS = 4;
/** In a silence a piece still goes out this often: the other side can tell a quiet person from a lost one. */
export const HEARTBEAT_CHUNKS = 15;
/** What a piece waits before it leaves: its own length and the capture buffer (ms). Part of the delay of a relayed voice. */
export const CAPTURE_DELAY_MS = (CHUNK_SAMPLES / RELAY_RATE) * 1000 + 85;
/**
 * How long playback is held back to even out the network (seconds). Nothing is ever played faster or over something else to catch up (the voice
 * would sound different): with more than `MAX_BACKLOG` waiting, silent pieces are left out, and speech only beyond `HARD_BACKLOG`.
 */
export const PLAY_DELAY = 0.15;
export const MAX_BACKLOG = 0.6;
export const HARD_BACKLOG = 1.5;

const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337,
  371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484,
  7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const INDEX_SHIFT = [-1, -1, -1, -1, 2, 4, 6, 8];

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** One step of the decoder, shared with the encoder so that both stay in step. */
function apply(code: number, state: { pred: number; index: number }): void {
  const step = STEPS[state.index];
  let diff = step >> 3;
  if (code & 4) diff += step;
  if (code & 2) diff += step >> 1;
  if (code & 1) diff += step >> 2;
  state.pred = clamp(state.pred + (code & 8 ? -diff : diff), -32768, 32767);
  state.index = clamp(state.index + INDEX_SHIFT[code & 7], 0, 88);
}

/** Bytes: the predictor (int16, little endian) and the step index to start from, then two samples a byte (the first in the low half). */
export function encodeAdpcm(pcm: Int16Array, state: { pred: number; index: number }): Uint8Array {
  const out = new Uint8Array(3 + Math.ceil(pcm.length / 2));
  out[0] = state.pred & 255;
  out[1] = (state.pred >> 8) & 255;
  out[2] = state.index;
  for (let i = 0; i < pcm.length; i++) {
    const step = STEPS[state.index];
    let diff = pcm[i] - state.pred;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }
    code |= Math.min(7, Math.floor((diff * 4) / step));
    apply(code, state);
    out[3 + (i >> 1)] |= code << (i & 1 ? 4 : 0);
  }
  return out;
}

export function decodeAdpcm(bytes: Uint8Array): Int16Array {
  if (bytes.length < 3) return new Int16Array(0);
  const state = { pred: ((bytes[0] | (bytes[1] << 8)) << 16) >> 16, index: clamp(bytes[2], 0, 88) };
  const out = new Int16Array((bytes.length - 3) * 2);
  for (let i = 0; i < out.length; i++) {
    apply((bytes[3 + (i >> 1)] >> (i & 1 ? 4 : 0)) & 15, state);
    out[i] = state.pred;
  }
  return out;
}

function isSilent(pcm: Int16Array): boolean {
  let energy = 0;
  for (let i = 0; i < pcm.length; i++) energy += (pcm[i] / 32768) ** 2;
  return Math.sqrt(energy / pcm.length) < SILENCE_RMS;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  try {
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** What the resampler lets through (Hz): a little under half of RELAY_RATE. */
const CUTOFF_HZ = 7200;
/** Input samples the filter looks at on each side, at 48 kHz, and the fractions of a sample it has weights for. */
const FILTER_HALF = 40;
const PHASES = 32;

/**
 * The weights of the low-pass (a sinc under a Hamming window), one row per fraction of an input sample. Taking one sample in three without it
 * folds all that is above 8 kHz (every "s") back into the voice as lower, wrong tones.
 */
function lowPass(inputRate: number): Float32Array[] {
  const half = Math.ceil((FILTER_HALF * inputRate) / 48_000);
  const fc = Math.min(CUTOFF_HZ / inputRate, 0.5);
  return Array.from({ length: PHASES }, (_, p) => {
    const row = new Float32Array(2 * half + 1);
    let total = 0;
    for (let i = 0; i < row.length; i++) {
      const t = i - half - p / PHASES;
      const sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
      row[i] = sinc * (0.54 + 0.46 * Math.cos((Math.PI * t) / (half + 1)));
      total += row[i];
    }
    for (let i = 0; i < row.length; i++) row[i] /= total;
    return row;
  });
}

/**
 * Turns the microphone's samples into the pieces to send: down to 16 kHz, cut, and the silences left out (after a short hangover, and with a
 * heartbeat now and then). `force` makes the next piece go out whatever it holds.
 */
export function createChunker(inputRate: number, onChunk: (data: string) => void): { push(samples: Float32Array): void; force(): void } {
  const ratio = inputRate / RELAY_RATE;
  const state = { pred: 0, index: 0 };
  const chunk = new Int16Array(CHUNK_SAMPLES);
  let filled = 0;
  let energy = 0;
  let quiet = 0;
  let forced = 1;
  // The resampler: each output sample is a weighted sum of the input around its place (a few tenths of a millisecond behind).
  const rows = lowPass(inputRate);
  const taps = rows[0].length;
  const history = new Float32Array(taps * 2); // each sample twice, so that the last `taps` are always one run
  let at = 0;
  let need = ratio;

  function emit(): void {
    const loud = Math.sqrt(energy / CHUNK_SAMPLES) >= SILENCE_RMS;
    quiet = loud ? 0 : quiet + 1;
    if (loud || quiet <= HANGOVER_CHUNKS || quiet % HEARTBEAT_CHUNKS === 0 || forced > 0) onChunk(toBase64(encodeAdpcm(chunk, state)));
    forced = Math.max(0, forced - 1);
    filled = 0;
    energy = 0;
  }

  return {
    force: () => {
      forced = Math.max(forced, 4);
    },
    push(samples) {
      for (let i = 0; i < samples.length; i++) {
        history[at] = history[at + taps] = samples[i];
        at = (at + 1) % taps;
        need -= 1;
        if (need > 0) continue;
        const row = rows[Math.min(PHASES - 1, Math.floor(-need * PHASES))]; // how far past its place the output sample is
        let sum = 0;
        for (let k = 0; k < taps; k++) sum += history[at + k] * row[taps - 1 - k];
        const v = clamp(sum, -1, 1);
        // A rate below 16 kHz would owe more than one output sample here; no capture device gives that.
        need += ratio;
        chunk[filled++] = Math.round(v * 32767);
        energy += v * v;
        if (filled === CHUNK_SAMPLES) emit();
      }
    },
  };
}

/** The other person's voice, as a stream for the same audio element a direct call uses. */
export interface RelayPlayer {
  readonly stream: MediaStream | null;
  push(data: string): void;
  /** How long the last piece had to wait before it was played (seconds). */
  wait?(): number;
  close(): void;
}

/** What the call flow needs of the audio side of the relay; tests use a fake. */
export interface RelayAudio {
  /** Can this browser capture and play this way? */
  supported(): boolean;
  /** Call from the tap that starts or answers a call: some browsers only let sound start from one. */
  prime(): void;
  capture(mic: MediaStream, onChunk: (data: string) => void): { force(): void; stop(): void };
  player(): RelayPlayer;
  /** A phone stops the sound when the page is put away or a call comes in: ask for it again. */
  resume?(): void;
}

let context: AudioContext | null = null;
function audioContext(): AudioContext {
  if (!context || context.state === "closed") context = new AudioContext();
  if (context.state === "suspended") void context.resume().catch(() => {});
  return context;
}

export const relayAudio: RelayAudio = {
  supported: () => typeof AudioContext !== "undefined" && typeof AudioContext.prototype.createScriptProcessor === "function" && typeof AudioContext.prototype.createMediaStreamDestination === "function",

  prime() {
    // A tap anywhere is a chance to get the sound back where a browser only gives it for one.
    if (typeof document !== "undefined") document.addEventListener("pointerdown", () => this.resume?.(), { passive: true, once: true });
    try {
      if (this.supported()) audioContext();
    } catch {
      /* no audio context now: the call goes on, directly */
    }
  },

  resume() {
    if (context && context.state !== "running" && context.state !== "closed") void context.resume()?.catch(() => {});
  },

  capture(mic, onChunk) {
    const ctx = audioContext();
    const chunker = createChunker(ctx.sampleRate, onChunk);
    const source = ctx.createMediaStreamSource(mic);
    // A ScriptProcessor is the old way, kept because it needs no separate worklet file and every browser has it.
    const node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => chunker.push(e.inputBuffer.getChannelData(0));
    source.connect(node);
    node.connect(ctx.destination); // it only runs while connected; it writes nothing, so nothing is heard
    return {
      force: () => chunker.force(),
      stop() {
        node.onaudioprocess = null;
        source.disconnect();
        node.disconnect();
      },
    };
  },

  player() {
    const ctx = audioContext();
    const out = ctx.createMediaStreamDestination();
    let next = 0;
    let closed = false;
    let waited = 0;
    return {
      stream: out.stream,
      wait: () => waited,
      push(data) {
        if (closed) return;
        const pcm = decodeAdpcm(fromBase64(data));
        if (!pcm.length) return;
        const buffer = ctx.createBuffer(1, pcm.length, RELAY_RATE);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.connect(out);
        // After a pause, start again a little ahead of now. When too much has piled up (a burst after a stall), this piece is dropped: what is
        // already scheduled cannot be taken back, and starting earlier than it ends would play two voices on top of each other.
        if (next < ctx.currentTime) next = ctx.currentTime + PLAY_DELAY;
        else if (next - ctx.currentTime > MAX_BACKLOG && (next - ctx.currentTime > HARD_BACKLOG || isSilent(pcm))) return;
        waited = next - ctx.currentTime;
        node.start(next);
        next += buffer.duration;
      },
      close() {
        closed = true;
        for (const t of out.stream.getTracks()) t.stop();
      },
    };
  },
};

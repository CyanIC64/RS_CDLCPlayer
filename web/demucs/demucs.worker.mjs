/* demucs.worker.mjs - Demucs (htdemucs_6s) stem separation inside the browser, for Play Song.

   Runs in a module Web Worker, so the page stays usable while it works. The network itself is an ONNX model
   (demucs_web/export_htdemucs.py made it from the toolkit's own htdemucs_6s weights) run by onnxruntime-web:
   WebGPU when the browser has it, else WebAssembly on every core. Everything around the network is here, a
   line-by-line copy of the numpy reference in export_htdemucs.py, which matches Demucs itself to -55..-93 dB:

     the song is standardised by its mono mean / std, cut in 7.8 s segments (25 % overlap, triangular blend; a
     short last segment is padded with the real audio around it), and for each segment
       spec   STFT, nfft 4096, hop 1024, reflect padding, periodic Hann, normalized; complex as 4 channels
       ONNX   (mag, mix) -> (spec, wave): each source's spectrogram and time-branch waveform
       ispec  inverse STFT of spec, + wave

   Messages in:   {cmd:"run", left, right (Float32Array, 44.1 kHz), model:"<url>", wasm:"<url dir>"}
                  {cmd:"cancel"}
   Messages out:  {type:"progress", p:0..1, text}
                  {type:"done", sources:[names], stems:[[L,R], ...] (Float32Array, transferred), ep, seconds}
                  {type:"error", message} / {type:"cancelled"}                                                   */
import * as ort from "./ort.webgpu.min.mjs";

const NFFT = 4096, HOP = 1024, HALF = NFFT / 2;
let cancelled = false;

/* ── FFT (radix-2, complex, in place) ───────────────────────────────────────────────────────────── */
const N = NFFT, LOG2N = 12;
const REV = new Uint32Array(N);
for (let i = 0; i < N; i++){ let r = 0; for (let b = 0; b < LOG2N; b++) r |= ((i >> b) & 1) << (LOG2N - 1 - b); REV[i] = r; }
const COS = new Float64Array(N / 2), SIN = new Float64Array(N / 2);
for (let i = 0; i < N / 2; i++){ COS[i] = Math.cos(2 * Math.PI * i / N); SIN[i] = Math.sin(2 * Math.PI * i / N); }
function fft(re, im, inverse){
  for (let i = 0; i < N; i++){ const j = REV[i]; if (j > i){ let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inverse ? 1 : -1;
  for (let size = 2; size <= N; size <<= 1){
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size){
      for (let k = 0; k < half; k++){
        const wr = COS[k * step], wi = sg * SIN[k * step];
        const a = s + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
}
const WIN = new Float64Array(NFFT);                               // periodic Hann (torch.hann_window)
for (let i = 0; i < NFFT; i++) WIN[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFFT);

/* numpy np.pad(mode="reflect"): mirror without repeating the edge sample */
function reflectPad(x, left, right){
  const L = x.length, out = new Float64Array(L + left + right);
  const at = (i) => { while (i < 0 || i >= L){ if (i < 0) i = -i; if (i >= L) i = 2 * (L - 1) - i; } return i; };
  for (let i = 0; i < out.length; i++) out[i] = x[at(i - left)];
  return out;
}

/* HTDemucs._spec for one channel: -> {re, im} each [HALF * le] laid out [f][t] */
function spec1(x, le){
  const pad = HOP / 2 * 3;
  const a = reflectPad(x, pad, pad + le * HOP - x.length);
  const b = reflectPad(a, NFFT / 2, NFFT / 2);                     // torch.stft center=True
  const nfr = 1 + Math.floor((b.length - NFFT) / HOP);
  const re = new Float32Array(HALF * le), im = new Float32Array(HALF * le);
  const fr = new Float64Array(NFFT), fi = new Float64Array(NFFT), sc = 1 / Math.sqrt(NFFT);
  for (let t = 0; t < le; t++){
    const f0 = (t + 2) * HOP;                                       // frames 2 .. 2+le of nfr
    if (t + 2 >= nfr) break;
    for (let i = 0; i < NFFT; i++){ fr[i] = b[f0 + i] * WIN[i]; fi[i] = 0; }
    fft(fr, fi, false);
    for (let f = 0; f < HALF; f++){ re[f * le + t] = fr[f] * sc; im[f * le + t] = fi[f] * sc; }
  }
  return { re, im };
}

/* ── the model: cached in the browser's private file storage after the first load ─────────────── */
async function modelBytes(url, size, report, parts, sha256){
  let dir = null;
  try { dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("demucs", { create:true }); } catch (e) { dir = null; }
  const name = url.split("/").pop();
  if (dir){
    try {
      const fh = await dir.getFileHandle(name);
      const f = await fh.getFile();
      if (f.size > 0 && f.size === size) return new Uint8Array(await f.arrayBuffer());   // the cached copy is whole
    } catch (e) { /* not cached yet */ }
  }
  report(0.01, "loading the Demucs model (once)");
  let bytes;
  if (parts && parts.length){
    /* the web edition keeps the model in pieces (GitHub takes no file over 100 MB): fetched one after another,
       joined, and checked against the whole model's SHA-256 before use */
    bytes = new Uint8Array(size);
    let at = 0;
    for (let i = 0; i < parts.length; i++){
      report(0.01, `loading the Demucs model (once): part ${i + 1} of ${parts.length}`);
      const r = await fetch(new URL(parts[i], url).href);
      if (!r.ok) throw new Error("model part " + (i + 1) + ": HTTP " + r.status);
      const b = new Uint8Array(await r.arrayBuffer());
      if (at + b.length > size) throw new Error("model parts are larger than the model");
      bytes.set(b, at); at += b.length;
    }
    if (at !== size) throw new Error(`model parts add up to ${at} bytes, not ${size}`);
    if (sha256 && crypto.subtle){
      const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) => x.toString(16).padStart(2, "0")).join("");
      if (h !== sha256) throw new Error("the joined model does not match its checksum");
    }
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error("model: HTTP " + res.status);
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (dir){
    try {
      const fh = await dir.getFileHandle(name, { create:true });
      const w = await fh.createWritable(); await w.write(bytes); await w.close();
    } catch (e) { /* storage full or refused: it is fetched again next time */ }
  }
  return bytes;
}

async function session(bytes, wasmDir, report, only){
  ort.env.wasm.wasmPaths = wasmDir;
  /* one thread: with several, onnxruntime-web hangs here. Its helper threads are workers started by this worker,
     and the browser cannot start them while this worker waits for them (tested 2026-12-15: a cross-origin isolated
     page, onnxruntime-web 1.31.1, Chrome - 4 threads never get past creating the session, also in its proxy mode;
     on the page itself they work). The desktop's page is isolated, so this had hung its processor path. */
  ort.env.wasm.numThreads = 1;
  const tries = [];
  if (only) tries.push(only);                                       // a given engine (tests, a remembered choice)
  else { if (navigator.gpu) tries.push("webgpu"); tries.push("wasm"); }
  let lastErr = null;
  for (const ep of tries){
    try {
      report(0.02, ep === "webgpu" ? "starting Demucs on the graphics card" : "starting Demucs on the processor");
      const s = await ort.InferenceSession.create(bytes, { executionProviders:[ep], graphOptimizationLevel:"all" });
      return { s, ep };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("no ONNX runtime");
}

/* ── the whole song ─────────────────────────────────────────────────────────────────────────────── */
async function run(msg){
  const t0 = performance.now();
  const meta = msg.meta;                                            // {sources, segment, frames}
  const S = meta.sources.length, SEG = meta.segment, LE = meta.frames;
  const report = (p, text) => postMessage({ type:"progress", p, text });
  const bytes = await modelBytes(msg.model, meta.bytes, report, meta.parts, meta.sha256);
  let { s: sess, ep } = await session(bytes, msg.wasm, report, msg.ep);
  const L = msg.left.length;
  // standardise by the mono mix (demucs.api.Separator): mean, std with ddof=1
  let mean = 0; for (let i = 0; i < L; i++) mean += (msg.left[i] + msg.right[i]) * 0.5;
  mean /= L;
  let v = 0; for (let i = 0; i < L; i++){ const d = (msg.left[i] + msg.right[i]) * 0.5 - mean; v += d * d; }
  const std = Math.sqrt(v / Math.max(1, L - 1)) + 1e-8;
  const x = [new Float32Array(L), new Float32Array(L)];
  for (let i = 0; i < L; i++){ x[0][i] = (msg.left[i] - mean) / std; x[1][i] = (msg.right[i] - mean) / std; }

  const stride = Math.floor(0.75 * SEG);
  const weight = new Float32Array(SEG);
  for (let i = 0; i < SEG; i++) weight[i] = i < (SEG >> 1) ? i + 1 : SEG - i;
  let wmax = 0; for (const w of weight) wmax = Math.max(wmax, w);
  for (let i = 0; i < SEG; i++) weight[i] /= wmax;
  let out = [], wsum = null;
  const fresh = () => { out = []; for (let k = 0; k < S * 2; k++) out.push(new Float32Array(L)); wsum = new Float32Array(L); };
  fresh();
  const offsets = []; for (let o = 0; o < L; o += stride) offsets.push(o);

  /* The self-check: the stems of a segment add up to the music in it (measured here: -25 dB of difference on the
     graphics card and on the processor alike). Some phones' graphics chips compute this network wrongly and give
     loud noise; a segment whose stems are that far off (or not numbers at all) means the engine cannot be trusted:
     on the graphics card the separation starts again on the processor, on the processor it stops with an error. */
  const CHECK_DB = -12;
  const sumC = [new Float64Array(SEG), new Float64Array(SEG)];
  const mag = new Float32Array(4 * HALF * LE), mix = new Float32Array(2 * SEG);
  for (let n = 0; n < offsets.length; n++){
    if (cancelled) return postMessage({ type:"cancelled" });
    const off = offsets[n], chunk = Math.min(SEG, L - off), delta = SEG - chunk, start = off - (delta >> 1);
    for (let c = 0; c < 2; c++)
      for (let i = 0; i < SEG; i++){ const j = start + i; mix[c * SEG + i] = j >= 0 && j < L ? x[c][j] : 0; }
    for (let c = 0; c < 2; c++){
      const z = spec1(mix.subarray(c * SEG, (c + 1) * SEG), LE);
      mag.set(z.re, (c * 2) * HALF * LE); mag.set(z.im, (c * 2 + 1) * HALF * LE);
    }
    const r = await sess.run({ mag:new ort.Tensor("float32", mag, [1, 4, HALF, LE]),
                               mix:new ort.Tensor("float32", mix, [1, 2, SEG]) });
    const sp = r.spec.data, wv = r.wave.data;                       // [1,S,4,HALF,LE], [1,S,2,SEG]
    const trim = (SEG - chunk) >> 1;
    sumC[0].fill(0); sumC[1].fill(0);
    // inverse STFT per source and channel (real part at +0, imaginary part one HALF*LE block later)
    for (let s = 0; s < S; s++){
      for (let c = 0; c < 2; c++){
        const reOff = ((s * 4) + c * 2) * HALF * LE, imOff = reOff + HALF * LE;
        const y = ispec1Split(sp, reOff, imOff, LE, SEG);
        const o = out[s * 2 + c], sc = sumC[c];
        for (let i = 0; i < chunk; i++){
          const k = trim + i, v = y[k] + wv[(s * 2 + c) * SEG + k];
          o[off + i] += weight[i] * v;
          sc[i] += v;
        }
      }
    }
    let eDiff = 0, eMix = 0;
    for (let c = 0; c < 2; c++) for (let i = 0; i < chunk; i++){
      const m = mix[c * SEG + trim + i], d = sumC[c][i] - m; eDiff += d * d; eMix += m * m;
    }
    const diffDb = 10 * Math.log10((eDiff + 1e-12) / (eMix + 1e-12));
    if (!Number.isFinite(eDiff) || (eMix > 1e-3 * chunk && diffDb > CHECK_DB)){
      if (r.spec.dispose) r.spec.dispose();
      if (r.wave.dispose) r.wave.dispose();
      if (ep === "wasm") throw new Error("Demucs gave wrong results on this device (stems " + (Number.isFinite(diffDb) ? diffDb.toFixed(0) + " dB" : "not numbers") + " off the music)");
      postMessage({ type:"fallback", from:ep, diffDb:Number.isFinite(diffDb) ? diffDb : null });
      report(0.02, "the graphics card gave wrong results: starting again on the processor");
      try { await sess.release(); } catch (e) {}
      ({ s: sess, ep } = await session(bytes, msg.wasm, report, "wasm"));
      fresh();
      n = -1;
      continue;
    }
    for (let i = 0; i < chunk; i++) wsum[off + i] += weight[i];
    if (r.spec.dispose) r.spec.dispose();
    if (r.wave.dispose) r.wave.dispose();
    report(0.03 + 0.97 * (n + 1) / offsets.length, `segment ${n + 1} of ${offsets.length} (${ep})`);
  }
  for (const o of out) for (let i = 0; i < L; i++) o[i] = o[i] / wsum[i] * std + mean;
  const stems = []; for (let s = 0; s < S; s++) stems.push([out[s * 2], out[s * 2 + 1]]);
  postMessage({ type:"done", sources:meta.sources, stems, ep, seconds:(performance.now() - t0) / 1000 },
              out.map((a) => a.buffer));
}

/* HTDemucs._ispec for one channel: real and imaginary parts at two offsets of one array (the ONNX output keeps
   them as channels, [f][t] each) -> Float64Array(length) */
function ispec1Split(arr, reOff, imOff, le, length){
  const nfr = le + 4, pad = HOP / 2 * 3;
  const full = (nfr - 1) * HOP + NFFT;
  const y = new Float64Array(full), wsum = new Float64Array(full);
  const fr = new Float64Array(NFFT), fi = new Float64Array(NFFT), sc = Math.sqrt(NFFT) / NFFT;
  for (let k = 0; k < nfr; k++){
    const t = k - 2;
    fr.fill(0); fi.fill(0);
    if (t >= 0 && t < le){
      for (let f = 0; f < HALF; f++){ fr[f] = arr[reOff + f * le + t]; fi[f] = arr[imOff + f * le + t]; }
      fi[0] = 0;
      for (let f = 1; f < HALF; f++){ fr[NFFT - f] = fr[f]; fi[NFFT - f] = -fi[f]; }
    }
    fft(fr, fi, true);
    const s = k * HOP;
    for (let i = 0; i < NFFT; i++){ y[s + i] += fr[i] * sc * WIN[i]; wsum[s + i] += WIN[i] * WIN[i]; }
  }
  const out = new Float64Array(length), o0 = NFFT / 2 + pad;
  for (let i = 0; i < length; i++){ const j = o0 + i; out[i] = y[j] / Math.max(wsum[j], 1e-11); }
  return out;
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.cmd === "cancel"){ cancelled = true; return; }
  if (m.cmd === "run"){
    cancelled = false;
    try { await run(m); }
    catch (err){ postMessage({ type:"error", message:String((err && err.message) || err) }); }
  }
  if (m.cmd === "selftest"){                                       // spec -> ispec round trip, for the check page
    const L = m.x.length, le = Math.ceil(L / HOP);
    const z = spec1(m.x, le);
    const both = new Float32Array(2 * HALF * le); both.set(z.re, 0); both.set(z.im, HALF * le);
    const y = ispec1Split(both, 0, HALF * le, le, L);
    postMessage({ type:"selftest", re:z.re, im:z.im, y:Float32Array.from(y) });
  }
};

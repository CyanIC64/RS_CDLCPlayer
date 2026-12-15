/* notes.worker.mjs - Play Song's note detection (experimental): Spotify Basic Pitch (basic_pitch.onnx, Apache-2.0,
   see basic_pitch.README.md) on the guitar input, in onnxruntime-web (the copy the stem separation uses).

   {cmd:"init", model, wasm}     load the model                     -> {type:"ready", ms} | {type:"error", message}
   {cmd:"run", x, tEnd, rate}    x: Float32Array(43844), ~2 s mono at 22050 Hz, ending at chart time tEnd
                                 -> {type:"notes", note: Float32Array(172*88), tEnd, rate, ms}
   `note` is the model's "a note of this key is sounding" probability per frame (256 samples) and piano key
   (A0..C8); onsets and the pitch contour are not used here. */
import * as ort from "../demucs/ort.webgpu.min.mjs";

let sess = null, inName = "", noteName = "";

postMessage({ type:"stage", text:"worker loaded" });
onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.cmd === "init"){
      const t0 = performance.now();
      ort.env.wasm.wasmPaths = m.wasm;
      ort.env.wasm.numThreads = m.threads || 1;                        // a small model: one thread is plenty
      postMessage({ type:"stage", text:"fetching the model" });
      const bytes = await (await fetch(m.model)).arrayBuffer();
      postMessage({ type:"stage", text:"creating the session (" + bytes.byteLength + " bytes)" });
      sess = await ort.InferenceSession.create(bytes, { executionProviders:[m.ep || "wasm"], graphOptimizationLevel:"all" });
      inName = sess.inputNames[0];
      /* outputs: :0 contour (264 bins), :1 note, :2 onset (88 keys each) - as basic_pitch exports them */
      noteName = sess.outputNames.find((n) => /:1$/.test(n)) || sess.outputNames[1];
      postMessage({ type:"ready", ms:performance.now() - t0 });
    } else if (m.cmd === "run"){
      const t0 = performance.now();
      const r = await sess.run({ [inName]: new ort.Tensor("float32", m.x, [1, m.x.length, 1]) }, [noteName]);
      const note = r[noteName].data;
      postMessage({ type:"notes", note, tEnd:m.tEnd, rate:m.rate, ms:performance.now() - t0 }, [note.buffer]);
    }
  } catch (err){
    postMessage({ type:"error", message:String((err && err.message) || err) });
  }
};

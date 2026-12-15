/* notes.tap.mjs - AudioWorklet for Play Song's note detection: passes the guitar input to the page in 1024-sample
   blocks, each with the context time its last sample was captured at. */
class NotesTap extends AudioWorkletProcessor {
  constructor(){ super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs){
    const ch = inputs[0] && inputs[0][0];
    if (ch){
      for (let i = 0; i < ch.length; i++){
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length){
          this.port.postMessage({ x:this.buf, t:(currentFrame + i + 1)/sampleRate }, [this.buf.buffer]);
          this.buf = new Float32Array(1024); this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("notes-tap", NotesTap);

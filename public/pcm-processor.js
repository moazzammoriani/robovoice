class PCM16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.pending = [];
    this.readPosition = 0;
    this.output = new Int16Array(2048);
    this.outputIndex = 0;
    this.levelTick = 0;
    this.port.onmessage = (event) => {
      if (event.data?.type === "enabled") this.enabled = event.data.enabled;
    };
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;

    let sum = 0;
    for (let index = 0; index < input.length; index += 1) {
      sum += input[index] * input[index];
      this.pending.push(input[index]);
    }

    this.levelTick += 1;
    if (this.levelTick % 6 === 0) {
      this.port.postMessage({ type: "level", value: Math.min(1, Math.sqrt(sum / input.length) * 5) });
    }

    const ratio = sampleRate / 16000;
    while (this.readPosition + ratio <= this.pending.length) {
      const start = Math.floor(this.readPosition);
      const end = Math.max(start + 1, Math.floor(this.readPosition + ratio));
      let average = 0;
      for (let index = start; index < end; index += 1) average += this.pending[index] || 0;
      average /= end - start;

      if (this.enabled) {
        const clamped = Math.max(-1, Math.min(1, average));
        this.output[this.outputIndex] = clamped < 0 ? clamped * 32768 : clamped * 32767;
        this.outputIndex += 1;
        if (this.outputIndex === this.output.length) {
          const packet = this.output.buffer;
          this.port.postMessage(packet, [packet]);
          this.output = new Int16Array(2048);
          this.outputIndex = 0;
        }
      }
      this.readPosition += ratio;
    }

    const consumed = Math.floor(this.readPosition);
    if (consumed > 0) {
      this.pending.splice(0, consumed);
      this.readPosition -= consumed;
    }
    return true;
  }
}

registerProcessor("pcm16-capture", PCM16CaptureProcessor);


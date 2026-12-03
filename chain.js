/**
 * chain.js - one frame through the model and the blend stage.
 *
 * Kept separate from the worker so the same code can be run headless in the tests. The worker owns
 * the rings and the model instance; this owns the per-frame signal path.
 *
 * The model delays its output by two frames (20 ms, measured). Frame k therefore carries the model
 * result for input frame k - 2, and the original audio handed to the blend stage comes from that
 * same frame, so both sides describe the same instant.
 */

import { BlendGuard, SpeechGate, FRAME } from './dsp.js';

export const CHANNELS = 2;
export const DELAY_FRAMES = 2;
const PCM_SCALE = 32768;

export class FrameChain {
  constructor(states, options = {}) {
    // states: one model state per channel per pass, channel-major (ch0 pass0, ch0 pass1, ch1 ...)
    this.states = states;
    this.passes = options.passes || Math.max(1, Math.round(states.length / CHANNELS));
    this.gate = new SpeechGate(options);
    this.lastVad = 0;
    // Every model pass delays its output by two frames, so the alignment follows the pass count.
    this.delay = DELAY_FRAMES * this.passes;
    this.guard = new BlendGuard(options);
    this.history = [];
    for (let i = 0; i < this.delay + 1; i++) this.history.push(new Float32Array(FRAME * CHANNELS));
    this.index = 0;
    this.scratch = new Float32Array(FRAME);
    this.wet = new Float32Array(FRAME);
    this.dry = new Float32Array(FRAME);
  }

  setStrength(percent) { this.guard.setStrength(percent); }
  setProtect(on) { this.guard.setProtect(on); }
  setGate(on) { this.gate.setEnabled(on); }

  /**
   * @param {Float32Array} input interleaved stereo, FRAME * CHANNELS samples
   * @param {Float32Array} output interleaved stereo, same length; written in place
   */
  process(input, output) {
    const slot = this.index % this.history.length;
    this.history[slot].set(input);
    const aligned = this.history[(this.index - this.delay + this.history.length) % this.history.length];
    this.index++;

    for (let ch = 0; ch < CHANNELS; ch++) {
      for (let i = 0; i < FRAME; i++) this.scratch[i] = input[i * CHANNELS + ch] * PCM_SCALE;
      let vad = 0;
      for (let p = 0; p < this.passes; p++) {
        // Each extra pass runs the model over the previous pass's output: the same model twice in a
        // row suppresses what one pass leaves behind.
        vad = this.states[ch * this.passes + p].processFrame(this.scratch);
      }
      this.lastVad = vad;
      for (let i = 0; i < FRAME; i++) {
        this.wet[i] = this.scratch[i] / PCM_SCALE;
        this.dry[i] = aligned[i * CHANNELS + ch];
      }
      this.guard.process(this.dry, this.wet);
      const gain = this.gate.step(vad);
      for (let i = 0; i < FRAME; i++) output[i * CHANNELS + ch] = this.wet[i] * gain;
    }
    return output;
  }
}

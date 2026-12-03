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

import { BlendGuard, FRAME } from './dsp.js';

export const CHANNELS = 2;
export const DELAY_FRAMES = 2;
const PCM_SCALE = 32768;

export class FrameChain {
  constructor(states, options = {}) {
    this.states = states;
    this.guard = new BlendGuard(options);
    this.history = [];
    for (let i = 0; i < DELAY_FRAMES + 1; i++) this.history.push(new Float32Array(FRAME * CHANNELS));
    this.index = 0;
    this.scratch = new Float32Array(FRAME);
    this.wet = new Float32Array(FRAME);
    this.dry = new Float32Array(FRAME);
  }

  setStrength(percent) { this.guard.setStrength(percent); }
  setProtect(on) { this.guard.setProtect(on); }

  /**
   * @param {Float32Array} input interleaved stereo, FRAME * CHANNELS samples
   * @param {Float32Array} output interleaved stereo, same length; written in place
   */
  process(input, output) {
    const slot = this.index % this.history.length;
    this.history[slot].set(input);
    const aligned = this.history[(this.index - DELAY_FRAMES + this.history.length) % this.history.length];
    this.index++;

    for (let ch = 0; ch < CHANNELS; ch++) {
      for (let i = 0; i < FRAME; i++) this.scratch[i] = input[i * CHANNELS + ch] * PCM_SCALE;
      this.states[ch].processFrame(this.scratch);
      for (let i = 0; i < FRAME; i++) {
        this.wet[i] = this.scratch[i] / PCM_SCALE;
        this.dry[i] = aligned[i * CHANNELS + ch];
      }
      this.guard.process(this.dry, this.wet);
      for (let i = 0; i < FRAME; i++) output[i * CHANNELS + ch] = this.wet[i];
    }
    return output;
  }
}

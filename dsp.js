/**
 * dsp.js - strength blend and voice floor. Shared by the audio worker and the Node tests.
 *
 * The model removes background music, but it also removes more than it should: quiet words and
 * half-covered speech get treated as noise and dropped. This stage sits after the model and
 *
 *   1. blends the model output with the untouched original (strength slider), and
 *   2. mixes the original back in whenever the model's output falls far below the original level
 *      while something is audible, so a word cannot disappear completely.
 *
 * Frames are 480 samples (10 ms at 48 kHz), the model's own frame size. The model delays its
 * output by two frames (20 ms); the worker feeds it delayed original audio so both sides line up.
 */

export const FRAME = 480;

/**
 * SpeechGate - the stage that actually removes music instead of lowering it.
 *
 * The model reports how likely each frame is to be speech. Music with no voice over it scores low,
 * so those frames are faded out; frames with a voice keep full level. Without this stage the model
 * only turns the music down, which is exactly what was still audible.
 */
export class SpeechGate {
  constructor(options = {}) {
    this.lo = 0.3;             // at or below this speech probability the frame is muted
    this.hi = 0.6;             // at or above it the frame passes untouched
    this.attack = 0.2;         // how fast the gate opens (per frame)
    this.release = 0.06;       // how fast it closes; slower so words do not chop
    this.enabled = options.gate !== false;
    this.gain = 0;
    if (options.attack != null) this.attack = options.attack;
    if (options.release != null) this.release = options.release;
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.enabled) this.gain = 1;
  }

  /** @param {number} vad speech probability for this frame @returns {number} gain to apply */
  step(vad) {
    if (!this.enabled) {
      this.gain = 1;
      return 1;
    }
    let target;
    if (vad >= this.hi) target = 1;
    else if (vad <= this.lo) target = 0;
    else target = (vad - this.lo) / (this.hi - this.lo);
    const a = target > this.gain ? this.attack : this.release;
    this.gain += (target - this.gain) * a;
    return this.gain;
  }
}

export class BlendGuard {
  constructor(options = {}) {
    this.strength = 0.85;      // 1 = model only, 0 = untouched original
    this.protect = true;
    this.floor = 0.22;         // the output never sits below 22% of the original while audio plays
    this.maxOriginal = 0.6;    // the original never supplies more than 60% of the output level
    this.gate = 0.0012;        // ~-58 dBFS: below this the frame counts as silence
    this.residual = 0;         // smoothed amount of original added by the guard
    this.limiter = 1;
    if (options.strength != null) this.setStrength(options.strength);
    if (options.protect != null) this.protect = !!options.protect;
  }

  setStrength(percent) {
    const v = Number(percent);
    this.strength = Number.isNaN(v) ? 1 : Math.min(1, Math.max(0, v / 100));
  }

  setProtect(on) {
    this.protect = !!on;
  }

  reset() {
    this.residual = 0;
    this.limiter = 1;
  }

  /** @param {Float32Array} dry aligned original frame @param {Float32Array} wet model output, modified in place */
  process(dry, wet) {
    const n = wet.length;
    if (this.strength < 1) {
      const keep = 1 - this.strength;
      for (let i = 0; i < n; i++) wet[i] = wet[i] * this.strength + dry[i] * keep;
    }

    let drySum = 0;
    let outSum = 0;
    for (let i = 0; i < n; i++) {
      drySum += dry[i] * dry[i];
      outSum += wet[i] * wet[i];
    }
    const dryRms = Math.sqrt(drySum / n);
    const outRms = Math.sqrt(outSum / n);

    let target = 0;
    if (this.protect && dryRms > this.gate) {
      target = Math.min(this.floor * dryRms, this.maxOriginal * dryRms);
    }
    let wanted = 0;
    if (outRms < target) {
      const missing = Math.sqrt(Math.max(0, target * target - outRms * outRms));
      wanted = Math.min(1, missing / Math.max(dryRms, 1e-9));
    }
    // quick to rescue a dropped word, slow to let go so the level does not pump
    this.residual += (wanted - this.residual) * (wanted > this.residual ? 0.55 : 0.07);
    if (this.residual > 0.001) {
      const r = this.residual;
      for (let i = 0; i < n; i++) wet[i] += dry[i] * r;
    }

    let peak = 0;
    for (let i = 0; i < n; i++) {
      const v = wet[i] < 0 ? -wet[i] : wet[i];
      if (v > peak) peak = v;
    }
    const gain = peak > 0.98 ? 0.98 / peak : 1;
    this.limiter = gain < this.limiter ? gain : this.limiter + (1 - this.limiter) * 0.15;
    if (this.limiter < 0.999) {
      for (let i = 0; i < n; i++) wet[i] *= this.limiter;
    }
    return { dryRms, outRms };
  }
}

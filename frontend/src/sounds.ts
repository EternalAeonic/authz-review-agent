class SoundEffects {
  private enabled = false;
  private ctx: AudioContext | null = null;

  setEnabled(value: boolean): void {
    this.enabled = value;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private canPlay(): boolean {
    if (!this.enabled || typeof window === 'undefined') return false;
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return false;
      }
    } catch {
      // Ignore matchMedia errors
    }
    return true;
  }

  private getContext(): AudioContext | null {
    if (!this.canPlay()) return null;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  private tone(
    freq: number,
    durationSec: number,
    type: OscillatorType = 'square',
    gainLevel = 0.04,
    delaySec = 0,
  ): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const now = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainLevel, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + durationSec + 0.01);
  }

  click(): void {
    this.tone(680, 0.035, 'square', 0.025);
  }

  start(): void {
    this.tone(440, 0.07, 'triangle', 0.04, 0);
    this.tone(660, 0.09, 'triangle', 0.04, 0.07);
  }

  step(): void {
    this.tone(520, 0.06, 'sine', 0.035);
  }

  ask(): void {
    this.tone(587, 0.08, 'triangle', 0.04, 0);
    this.tone(784, 0.1, 'triangle', 0.04, 0.08);
  }

  finding(): void {
    this.tone(440, 0.08, 'sawtooth', 0.03, 0);
    this.tone(392, 0.1, 'sawtooth', 0.03, 0.08);
  }

  verified(): void {
    this.tone(587, 0.06, 'sine', 0.035, 0);
    this.tone(880, 0.09, 'sine', 0.035, 0.06);
  }

  approve(): void {
    this.tone(523, 0.07, 'triangle', 0.04, 0);
    this.tone(659, 0.07, 'triangle', 0.04, 0.06);
    this.tone(784, 0.11, 'triangle', 0.04, 0.12);
  }

  reject(): void {
    this.tone(349, 0.08, 'sawtooth', 0.035, 0);
    this.tone(262, 0.12, 'sawtooth', 0.035, 0.08);
  }

  stop(): void {
    this.tone(300, 0.14, 'square', 0.035);
  }

  error(): void {
    this.tone(220, 0.11, 'sawtooth', 0.04, 0);
    this.tone(185, 0.14, 'sawtooth', 0.04, 0.11);
  }
}

export const sound = new SoundEffects();

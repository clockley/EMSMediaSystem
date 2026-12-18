// Probe sooner after two quick replies. React immediately to a slow sample,
// but decay its influence gradually so that jitter doesn't toggle the timers.
export class LinkTiming {
  constructor() {
    this.reset();
  }

  reset() {
    this.samples = 0;
    this.rtt = 0;
  }

  observe(elapsedMs) {
    this.rtt = Math.max(elapsedMs, this.rtt * 0.75);
    this.samples++;
  }

  get idleMs() {
    return this.samples < 2 ? 2000 : Math.round(Math.min(2000, Math.max(1000, 6 * this.rtt)));
  }

  get requestMs() {
    return this.idleMs / 2;
  }

  get wakeMs() {
    return this.samples ? Math.min(1500, Math.max(800, 4 * this.rtt)) : 1500;
  }
}

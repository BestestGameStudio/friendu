// Barge-in timing, apart from Discord so it can be tested: a speaker counts as talking over the
// bot once their voice has stayed active for `thresholdMs` without a break. Fed by the
// receiver's speaking map, which reports `start` on someone's first packet and `end` after
// 100ms without one, so a cough, a click or a one-word "mm" ends before the threshold.

export class BargeInDetector {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly thresholdMs: number,
    private readonly onBargeIn: (userId: string) => void,
  ) {}

  /** Their voice became active. */
  start(userId: string): void {
    if (this.timers.has(userId)) return;
    this.timers.set(
      userId,
      setTimeout(() => {
        this.timers.delete(userId);
        this.onBargeIn(userId);
      }, this.thresholdMs),
    );
  }

  /** Their voice went quiet before the threshold: a blip, not a barge-in. */
  end(userId: string): void {
    clearTimeout(this.timers.get(userId));
    this.timers.delete(userId);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

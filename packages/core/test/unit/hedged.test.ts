import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hedged } from "../../src/llm/hedged.ts";

const never = () => new Promise<string>(() => undefined);

describe("backup requests", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("sends the backup only when the first is late, and cancels the one that lost", async () => {
    const signals: AbortSignal[] = [];
    const answer = hedged((signal) => (signals.push(signal), signals.length === 1 ? never() : Promise.resolve("second")), { starts: [0, 1_000], timeoutMs: 6_000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(signals).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toBe("second");
    expect(signals[0]!.aborted).toBe(true);
    // The winner may still be streaming.
    expect(signals[1]!.aborted).toBe(false);
  });

  it("sends one request when it answers in time", async () => {
    let sent = 0;
    await expect(hedged(async () => (sent += 1), { starts: [0, 1_000], timeoutMs: 6_000 })).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toBe(1);
  });

  it("tries the next at once after a failure, and reports the last one when all fail", async () => {
    let sent = 0;
    await expect(hedged(async () => { throw new Error(`no ${(sent += 1)}`); }, { starts: [0, 1_000, 2_000], timeoutMs: 6_000 })).rejects.toThrow("no 3");
    expect(sent).toBe(3);
  });

  it("gives up in the end, and cancels everything", async () => {
    const signals: AbortSignal[] = [];
    const answer = hedged((signal) => (signals.push(signal), never()), { starts: [0, 1_000], timeoutMs: 3_000 });
    const failed = expect(answer).rejects.toThrow("No answer in time.");
    await vi.advanceTimersByTimeAsync(3_000);
    await failed;
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

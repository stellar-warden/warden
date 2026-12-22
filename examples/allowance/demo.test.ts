import { describe, expect, it } from "vitest";
import { runOfflineDemo } from "./demo.js";

describe("allowance demo (offline)", () => {
  it("demo_offline_exits_zero_and_prints_every_step", async () => {
    const lines: string[] = [];
    const steps = await runOfflineDemo((l) => lines.push(l));
    expect(steps).toHaveLength(10);
    expect(steps.filter((s) => s.outcome.startsWith("UNEXPECTED"))).toEqual([]);
    const out = lines.join("\n");
    expect(out).toMatch(/\[10\]/);
    expect(steps[1]!.outcome).toMatch(/permitted/);
    expect(steps[2]!.outcome).toMatch(/over_max_per_tx/);
    expect(steps[3]!.outcome).toMatch(/over_rolling_cap/);
    expect(steps[4]!.outcome).toMatch(/refused: wrong_function/);
    expect(steps[5]!.outcome).toMatch(/refused/);
    expect(steps[7]!.outcome).toMatch(/permitted/);
    expect(steps[9]!.outcome).toMatch(/revoked/);
  });

  it("webhook_events_arrive_signed", async () => {
    const lines: string[] = [];
    await runOfflineDemo((l) => lines.push(l));
    const line = lines.find((l) => l.includes("webhook receiver got"))!;
    expect(line).toMatch(/limit_reached \(signature ok\)/);
    expect(line).toMatch(/revoked \(signature ok\)/);
    expect(line).not.toMatch(/BAD SIGNATURE/);
  });
});

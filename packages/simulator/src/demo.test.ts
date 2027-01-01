import { describe, expect, it } from "vitest";
import {
  formatDemoHelp,
  formatIncidentDemoReport,
  formatSimulatedMoney,
  parseDemoCliArgs,
  runIncidentDemo,
  type DemoScenarioPreset,
} from "./demo.js";

describe("Command-line incident demo", () => {
  it("runs repeatably for the default seed and formats all 5 stages clearly", () => {
    const runA = runIncidentDemo();
    const runB = runIncidentDemo();

    expect(runB).toEqual(runA);
    expect(runA.accuracyReport.isExactMatch).toBe(true);
    expect(runA.verificationSuite.allExactMatches).toBe(true);
    expect(runA.suggestions.length).toBeGreaterThanOrEqual(1);
    expect(runA.sampleOrders.length).toBeGreaterThan(0);

    const output = formatIncidentDemoReport(runA);
    expect(output).toContain("MAKEGOOD INCIDENT RECOVERY DEMO");
    expect(output).toContain("1. DETECT UNUSUAL CHANGES");
    expect(output).toContain("2. TRACE AFFECTED ORDERS");
    expect(output).toContain("3. CALCULATE EXACT AMOUNTS");
    expect(output).toContain("4. PROPOSED RECOVERY PLAN (HUMAN APPROVAL REQUIRED)");
    expect(output).toContain(
      "DRAFT ONLY — no refunds or price changes run without a person's approval.",
    );
    expect(output).toContain("5. INDEPENDENT VERIFICATION");
    expect(output).toContain("EXACT MATCH");
    expect(output).toContain(
      "0 missed orders, 0 false matches, 0 false confirmations, 0 wrong amounts",
    );
  });

  it("supports all four scenario presets with 100% engine accuracy", () => {
    const presets: readonly DemoScenarioPreset[] = [
      "messy-overcharge",
      "overcharge",
      "undercharge",
      "messy-undercharge",
    ];

    for (const preset of presets) {
      const result = runIncidentDemo({ preset, seed: `preset-${preset}`, orderCount: 150 });
      expect(result.accuracyReport.isExactMatch).toBe(true);

      const report = formatIncidentDemoReport(result);
      if (preset.includes("undercharge")) {
        expect(report).toContain("Makegood never bills customers extra on undercharges");
        expect(result.engineOutcome.summary.totalConfirmedOwed.amount).toBe(0);
        expect(result.engineOutcome.summary.totalMerchantLoss.amount).toBeGreaterThan(0);
      } else {
        expect(result.engineOutcome.summary.totalConfirmedOwed.amount).toBeGreaterThan(0);
      }
    }
  });

  it("formats integer minor-unit money cleanly without floats", () => {
    expect(formatSimulatedMoney({ amount: 0, currency: "USD" })).toBe("$0.00");
    expect(formatSimulatedMoney({ amount: 61_240, currency: "USD" })).toBe("$612.40");
    expect(formatSimulatedMoney({ amount: 123_456_789, currency: "USD" })).toBe("$1,234,567.89");
    expect(formatSimulatedMoney({ amount: -505, currency: "USD" })).toBe("-$5.05");
    expect(formatSimulatedMoney({ amount: 12_500, currency: "JPY" })).toBe("JPY 12,500");
    expect(formatSimulatedMoney({ amount: 2_599, currency: "EUR" })).toBe("EUR 25.99");
  });

  it("parses CLI flags and rejects invalid arguments", () => {
    expect(parseDemoCliArgs([])).toEqual({ help: false, options: {} });
    expect(parseDemoCliArgs(["--help"])).toEqual({ help: true });
    expect(parseDemoCliArgs(["-h"])).toEqual({ help: true });
    expect(
      parseDemoCliArgs(["--", "--scenario", "undercharge", "--seed", "my-seed", "--orders", "100"]),
    ).toEqual({
      help: false,
      options: { preset: "undercharge", seed: "my-seed", orderCount: 100 },
    });

    expect(formatDemoHelp()).toContain("pnpm demo");

    expect(() => parseDemoCliArgs(["--scenario", "bogus"])).toThrow(RangeError);
    expect(() => parseDemoCliArgs(["--seed", ""])).toThrow(RangeError);
    expect(() => parseDemoCliArgs(["--orders", "0"])).toThrow(RangeError);
    expect(() => parseDemoCliArgs(["--unknown"])).toThrow(RangeError);
  });
});

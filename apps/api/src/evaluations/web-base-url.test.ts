import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluationsConfigFromEnv } from "./config.js";

/**
 * The web host itera-agent-credentials.devfellowship.com was retired on 2026-12-02 (plan
 * 20261202-fleet-infra-compaction, ADR-2): testmyagent.com is the live web host. The share link
 * /e/<slug> and the NFT `external_url` are built from ITERA_PUBLIC_WEB_BASE_URL, so the default must
 * name the live host and an override must win.
 */
describe("ITERA_PUBLIC_WEB_BASE_URL default", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("evaluations config defaults to the live web host and trims a trailing slash on an override", () => {
    expect(evaluationsConfigFromEnv({}).webBaseUrl).toBe("https://testmyagent.com");
    expect(evaluationsConfigFromEnv({ ITERA_PUBLIC_WEB_BASE_URL: "https://web.example//" }).webBaseUrl).toBe("https://web.example");
  });

  it("chain config defaults to the live web host and honours an override", async () => {
    vi.stubEnv("ITERA_PUBLIC_WEB_BASE_URL", "");
    delete process.env.ITERA_PUBLIC_WEB_BASE_URL;
    vi.resetModules();
    expect((await import("../chain/config.js")).PUBLIC_WEB_BASE_URL).toBe("https://testmyagent.com");

    vi.stubEnv("ITERA_PUBLIC_WEB_BASE_URL", "https://web.example/");
    vi.resetModules();
    expect((await import("../chain/config.js")).PUBLIC_WEB_BASE_URL).toBe("https://web.example");
  });
});

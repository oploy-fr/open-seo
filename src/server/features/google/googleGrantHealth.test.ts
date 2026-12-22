import { beforeEach, describe, expect, it, vi } from "vitest";
import { getGoogleGrantHealth } from "./googleGrantHealth";
import { GoogleGrantExpiredError } from "./googleOAuth";
import type * as GoogleOAuth from "./googleOAuth";

const mocks = vi.hoisted(() => ({
  getGoogleAccessToken: vi.fn(),
  selectLimit: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: mocks.selectLimit }) }),
    }),
  },
}));
vi.mock("./googleOAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof GoogleOAuth>()),
  getGoogleAccessToken: mocks.getGoogleAccessToken,
}));

describe("getGoogleGrantHealth", () => {
  const input = { userId: "user-1", providerId: "google-search-console" };
  const expiresAt = new Date("2026-12-29T10:00:00Z");

  beforeEach(() => {
    mocks.getGoogleAccessToken.mockResolvedValue("access");
    mocks.selectLimit.mockResolvedValue([{ refreshTokenExpiresAt: expiresAt }]);
  });

  it("reports a live grant with the expiry Google gave", async () => {
    await expect(getGoogleGrantHealth(input)).resolves.toEqual({
      expired: false,
      refreshTokenExpiresAt: expiresAt,
    });
  });

  it("reports a grant Google refuses to refresh as expired", async () => {
    mocks.getGoogleAccessToken.mockRejectedValue(
      new GoogleGrantExpiredError("refused"),
    );
    await expect(getGoogleGrantHealth(input)).resolves.toMatchObject({
      expired: true,
    });
  });

  it("does not call a network failure an expiry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getGoogleAccessToken.mockRejectedValue(new TypeError("fetch failed"));
    await expect(getGoogleGrantHealth(input)).resolves.toMatchObject({
      expired: false,
    });
  });
});

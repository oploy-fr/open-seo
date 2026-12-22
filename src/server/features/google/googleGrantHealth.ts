import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { account } from "@/db/schema";
import { getGoogleAccessToken, GoogleGrantExpiredError } from "./googleOAuth";

type GoogleGrantHealth = {
  expired: boolean;
  /** When Google will stop refreshing the grant, if it told us. */
  refreshTokenExpiresAt: Date | null;
};

/**
 * Whether a project's stored grant still works, so the settings page can say
 * so before a report fails. Minting a token refreshes it at most once an hour;
 * a network failure is not proof of expiry, so it reports the grant as live.
 */
export async function getGoogleGrantHealth(input: {
  userId: string;
  providerId: string;
  accountId?: string;
}): Promise<GoogleGrantHealth> {
  let expired = false;
  try {
    await getGoogleAccessToken(input);
  } catch (error) {
    if (!(error instanceof GoogleGrantExpiredError)) {
      console.error("google.oauth.grant_check_failed", {
        providerId: input.providerId,
        error,
      });
    }
    expired = error instanceof GoogleGrantExpiredError;
  }
  const [grant] = await db
    .select({ refreshTokenExpiresAt: account.refreshTokenExpiresAt })
    .from(account)
    .where(
      and(
        eq(account.userId, input.userId),
        eq(account.providerId, input.providerId),
        input.accountId ? eq(account.accountId, input.accountId) : undefined,
      ),
    )
    .limit(1);
  return {
    expired,
    refreshTokenExpiresAt: grant?.refreshTokenExpiresAt ?? null,
  };
}

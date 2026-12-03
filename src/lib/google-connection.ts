import { db } from "@/lib/db";
import { encryptSecret, decryptSecret } from "@/lib/crypto";
import { refreshGoogleAccessToken, revokeGoogleToken, GOOGLE_DRIVE_SCOPES } from "@/lib/services/google-oauth";
import { GoogleApiError, GOOGLE_RECONNECT_REQUIRED } from "@/lib/services/google-errors";
import { getGoogleDriveService } from "@/lib/services/google-drive";
import {
  CONNECTED_ACCOUNT_BASE_SELECT,
  hasConnectedAccountWatchColumns,
  isMissingSchemaColumnError,
  markSchemaCapability,
  resetSchemaCapabilitiesForTesting,
} from "@/lib/schema-compat";

/**
 * A single OAuth grant covers both Drive and Docs scopes (see the
 * ConnectedProvider schema comment), so every Google connection in this app
 * is stored under this one provider value.
 */
const PROVIDER = "GOOGLE_DRIVE" as const;

/**
 * Coalesces concurrent access-token refresh operations for the same userId
 * within the process so simultaneous webhook notifications, background jobs,
 * and interactive requests do not race to refresh the same OAuth grant.
 */
const inFlightTokenRefreshes = new Map<string, Promise<string>>();

export class GoogleNotConnectedError extends Error {
  constructor() {
    super("Google Drive isn't connected. Connect it in Settings to import files.");
    this.name = "GoogleNotConnectedError";
  }
}

export interface GoogleConnectionStatus {
  connected: boolean;
  email?: string;
  connectedAt?: Date;
  lastSyncedAt?: Date | null;
  syncStatus?: string | null;
  lastSyncError?: string | null;
  watchActive?: boolean;
  watchExpiresAt?: Date | null;
}

const GOOGLE_STATUS_SELECT = {
  id: true,
  externalId: true,
  connectedAt: true,
  lastSyncedAt: true,
  revokedAt: true,
  syncStatus: true,
  lastSyncError: true,
  watchChannelId: true,
  watchResourceId: true,
  watchExpiresAt: true,
} as const;

const GOOGLE_STATUS_FALLBACK_SELECT = {
  id: true,
  externalId: true,
  connectedAt: true,
  lastSyncedAt: true,
  revokedAt: true,
} as const;

export function resetGoogleWatchSchemaCacheForTesting() {
  resetSchemaCapabilitiesForTesting();
}

/** Connection status for display — never returns token material. */
export async function getGoogleConnectionStatus(userId: string): Promise<GoogleConnectionStatus> {
  try {
    let account: {
      id: string;
      externalId: string;
      connectedAt: Date;
      lastSyncedAt: Date | null;
      revokedAt?: Date | null;
      syncStatus?: string | null;
      lastSyncError?: string | null;
      watchChannelId?: string | null;
      watchResourceId?: string | null;
      watchExpiresAt?: Date | null;
    } | null = null;

    const watchColsSupported = await hasConnectedAccountWatchColumns();
    if (watchColsSupported) {
      try {
        account = await db.connectedAccount.findFirst({
          where: { userId, provider: PROVIDER, revokedAt: null },
          orderBy: { connectedAt: "desc" },
          select: GOOGLE_STATUS_SELECT,
        });
      } catch (queryErr: unknown) {
        if (isMissingSchemaColumnError(queryErr)) {
          markSchemaCapability("connectedAccountWatchColumns", false);
          account = await db.connectedAccount.findFirst({
            where: { userId, provider: PROVIDER, revokedAt: null },
            orderBy: { connectedAt: "desc" },
            select: GOOGLE_STATUS_FALLBACK_SELECT,
          });
        } else {
          throw queryErr;
        }
      }
    } else {
      account = await db.connectedAccount.findFirst({
        where: { userId, provider: PROVIDER, revokedAt: null },
        orderBy: { connectedAt: "desc" },
        select: GOOGLE_STATUS_FALLBACK_SELECT,
      });
    }

    if (!account) return { connected: false };
    const watchActive = Boolean(
      account.watchChannelId &&
        account.watchResourceId &&
        account.watchExpiresAt &&
        account.watchExpiresAt.getTime() > Date.now()
    );
    return {
      connected: true,
      email: account.externalId,
      connectedAt: account.connectedAt,
      lastSyncedAt: account.lastSyncedAt,
      syncStatus: account.syncStatus ?? "IDLE",
      lastSyncError: account.lastSyncError ?? null,
      watchActive,
      watchExpiresAt: account.watchExpiresAt ?? null,
    };
  } catch {
    return { connected: false };
  }
}

/** Upserts the connection after a successful OAuth callback. */
export async function saveGoogleConnection(input: {
  userId: string;
  email: string;
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
}): Promise<void> {
  const expiresAt = new Date(Date.now() + input.expiresInSeconds * 1000);
  const watchColsSupported = await hasConnectedAccountWatchColumns();
  await db.connectedAccount.upsert({
    where: { userId_provider_externalId: { userId: input.userId, provider: PROVIDER, externalId: input.email } },
    create: {
      userId: input.userId,
      provider: PROVIDER,
      externalId: input.email,
      accessToken: encryptSecret(input.accessToken),
      refreshToken: input.refreshToken ? encryptSecret(input.refreshToken) : null,
      expiresAt,
      scopes: GOOGLE_DRIVE_SCOPES,
      ...(watchColsSupported ? { syncStatus: "IDLE", lastSyncError: null } : {}),
    },
    update: {
      accessToken: encryptSecret(input.accessToken),
      // Google only returns a refresh_token on the first consent (or when
      // prompt=consent forces re-issuance, which buildGoogleAuthUrl always
      // sets) — don't overwrite a previously stored one with null if this
      // particular response happened not to include it.
      ...(input.refreshToken ? { refreshToken: encryptSecret(input.refreshToken) } : {}),
      expiresAt,
      scopes: GOOGLE_DRIVE_SCOPES,
      revokedAt: null,
      ...(watchColsSupported ? { syncStatus: "IDLE", lastSyncError: null } : {}),
    },
    ...(watchColsSupported ? {} : { select: { id: true } }),
  });
}

/**
 * Returns a currently-valid access token, transparently refreshing (and
 * persisting the refreshed token) if the stored one has expired. Throws
 * GoogleNotConnectedError if there's no connection, or the underlying
 * refresh error (already user-readable — see refreshGoogleAccessToken) if
 * the refresh itself fails, e.g. because access was revoked at Google.
 */
export async function getValidGoogleAccessToken(userId: string): Promise<string> {
  const existingRefresh = inFlightTokenRefreshes.get(userId);
  if (existingRefresh) {
    return existingRefresh;
  }

  const refreshPromise = (async () => {
    const watchColsSupported = await hasConnectedAccountWatchColumns();
    const account = (await db.connectedAccount.findFirst({
      where: { userId, provider: PROVIDER, revokedAt: null },
      orderBy: { connectedAt: "desc" },
      ...(watchColsSupported ? {} : { select: CONNECTED_ACCOUNT_BASE_SELECT }),
    })) as {
      id: string;
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      syncStatus?: string | null;
    } | null;
    if (!account) throw new GoogleNotConnectedError();

    const stillValid = account.expiresAt && account.expiresAt.getTime() - Date.now() > 60_000;
    if (stillValid) {
      return decryptSecret(account.accessToken);
    }

    if (!account.refreshToken) {
      if (watchColsSupported) {
        await db.connectedAccount
          .update({
            where: { id: account.id },
            data: { syncStatus: "RECONNECT_REQUIRED", lastSyncError: GOOGLE_RECONNECT_REQUIRED },
          })
          .catch(() => undefined);
      }
      throw new GoogleApiError(GOOGLE_RECONNECT_REQUIRED, { status: 401, publicMessage: GOOGLE_RECONNECT_REQUIRED });
    }

    try {
      const refreshed = await refreshGoogleAccessToken(decryptSecret(account.refreshToken));
      await db.connectedAccount.update({
        where: { id: account.id },
        data: {
          accessToken: encryptSecret(refreshed.access_token),
          expiresAt: new Date(Date.now() + refreshed.expires_in * 1000),
          ...(watchColsSupported && account.syncStatus === "RECONNECT_REQUIRED"
            ? { syncStatus: "IDLE", lastSyncError: null }
            : {}),
        },
        ...(watchColsSupported ? {} : { select: { id: true } }),
      });
      return refreshed.access_token;
    } catch (err) {
      if (watchColsSupported && err instanceof GoogleApiError && (err.status === 400 || err.status === 401)) {
        await db.connectedAccount
          .update({
            where: { id: account.id },
            data: { syncStatus: "RECONNECT_REQUIRED", lastSyncError: GOOGLE_RECONNECT_REQUIRED },
          })
          .catch(() => undefined);
      }
      throw err;
    }
  })();

  inFlightTokenRefreshes.set(userId, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    inFlightTokenRefreshes.delete(userId);
  }
}

/**
 * Disconnects Google Drive for this user. Imported Materials are never
 * touched (spec §8/§18) — only the ConnectedAccount row is marked revoked.
 * Active Drive push notification watch channels are stopped best-effort and
 * cleared so stale webhooks for the disconnected channel are rejected.
 */
export async function disconnectGoogleAccount(userId: string): Promise<void> {
  const watchColsSupported = await hasConnectedAccountWatchColumns();
  const account = (await db.connectedAccount.findFirst({
    where: { userId, provider: PROVIDER, revokedAt: null },
    ...(watchColsSupported ? {} : { select: CONNECTED_ACCOUNT_BASE_SELECT }),
  })) as {
    id: string;
    accessToken: string;
    watchChannelId?: string | null;
    watchResourceId?: string | null;
  } | null;
  if (!account) return;

  const accessToken = (() => {
    try {
      return decryptSecret(account.accessToken);
    } catch {
      return null;
    }
  })();

  if (accessToken && account.watchChannelId && account.watchResourceId) {
    await getGoogleDriveService()
      .stopWatchChannel({
        accessToken,
        channelId: account.watchChannelId,
        resourceId: account.watchResourceId,
      })
      .catch(() => undefined);
  }

  if (accessToken) {
    await revokeGoogleToken(accessToken);
  }

  await db.connectedAccount.update({
    where: { id: account.id },
    data: watchColsSupported
      ? {
          revokedAt: new Date(),
          watchChannelId: null,
          watchResourceId: null,
          watchTokenHash: null,
          watchExpiresAt: null,
          changesPageToken: null,
          lastWebhookMessageNumber: null,
          syncStatus: null,
          lastSyncError: null,
        }
      : {
          revokedAt: new Date(),
        },
    ...(watchColsSupported ? {} : { select: { id: true } }),
  });
}

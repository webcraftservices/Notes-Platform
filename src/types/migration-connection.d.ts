declare module "*scripts/migration-connection.mjs" {
  export interface PostgresUrlInspection {
    present: boolean;
    valid: boolean;
    error?: string;
    maskedHost?: string;
    port?: string;
    database?: string;
    schema?: string;
    sslMode?: string | null;
    isLocalhost?: boolean;
    isNeonHost?: boolean;
    isNeonPooler?: boolean;
    hasPgBouncerParam?: boolean;
    isPooled?: boolean;
    hostFingerprint?: string;
    isSharedDefaultDb?: boolean;
  }

  export interface DatabaseTargetComparison {
    sameTarget: boolean;
    reasons: string[];
    runtime: PostgresUrlInspection;
    direct: PostgresUrlInspection;
  }

  export interface MigrationConnectionResolution {
    ok: boolean;
    effectiveSource: string | null;
    effectiveUrl: string | null;
    target: PostgresUrlInspection;
    runtimeTarget: PostgresUrlInspection;
    directTarget: PostgresUrlInspection;
    hasExplicitDirectUrl: boolean;
    errors: string[];
    warnings: string[];
  }

  export function maskDatabaseHostname(hostname: string): string;
  export function inspectPostgresUrl(rawUrl: string | undefined): PostgresUrlInspection;
  export function compareDatabaseTargets(
    runtimeRawUrl: string | undefined,
    directRawUrl: string | undefined
  ): DatabaseTargetComparison;
  export function resolveMigrationDatabaseConnection(
    env?: Record<string, string | undefined>,
    options?: { allowDirectFallback?: boolean }
  ): MigrationConnectionResolution;
  export function formatSanitizedConnectionReport(resolution: MigrationConnectionResolution): string;
  export function parseEnvFileContent(content: string): Record<string, string>;
  export function loadEnvWithLocalDotenv(
    cwd?: string,
    baseEnv?: Record<string, string | undefined>
  ): Record<string, string | undefined>;
}

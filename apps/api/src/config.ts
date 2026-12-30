import 'dotenv/config';

export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string | undefined;
  pgliteDataDir: string;
  storageDir: string;
  jwtSecret: string;
  adminSecret: string;
  trustedExecution: boolean;
  safeProjectSql: boolean;
  s3Endpoint: string | undefined;
  s3Region: string;
  s3Bucket: string | undefined;
  s3AccessKeyId: string | undefined;
  s3SecretAccessKey: string | undefined;
  resendApiKey: string | undefined;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const isVercel = Boolean(process.env.VERCEL);
  const config = {
    port: Number(process.env.PORT ?? 4000),
    host: process.env.HOST ?? '0.0.0.0',
    databaseUrl: process.env.DATABASE_URL || undefined,
    pgliteDataDir: process.env.PGLITE_DATA_DIR ?? (isVercel ? '/tmp/pglite' : './data/pglite'),
    storageDir: process.env.STORAGE_DIR ?? (isVercel ? '/tmp/storage' : './data/storage'),
    jwtSecret: process.env.JWT_SECRET ?? 'dev-jwt-secret-change-in-production',
    adminSecret: process.env.ADMIN_SECRET ?? 'dev-admin-secret-change-in-production',
    trustedExecution: process.env.STACKWIRE_TRUSTED_EXECUTION === 'true',
    safeProjectSql: process.env.STACKWIRE_PROJECT_SQL_ENABLED === 'true' || (!isVercel && process.env.NODE_ENV !== 'production' && process.env.STACKWIRE_PROJECT_SQL_ENABLED !== 'false'),
    s3Endpoint: process.env.S3_ENDPOINT || process.env.AWS_ENDPOINT_URL_S3 || undefined,
    s3Region: process.env.S3_REGION ?? process.env.AWS_REGION ?? 'auto',
    s3Bucket: process.env.S3_BUCKET || undefined,
    s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || undefined,
    s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || undefined,
    resendApiKey: process.env.RESEND_API_KEY || undefined,
    ...overrides,
  };
  if (isVercel || process.env.NODE_ENV === 'production') {
    if (!config.databaseUrl) throw new Error('Set DATABASE_URL to a persistent PostgreSQL database before starting production');
    for (const [name, secret] of [['JWT_SECRET', config.jwtSecret], ['ADMIN_SECRET', config.adminSecret]]) {
      if (secret.trim().length < 32 || /^(dev-|change[-_ ])/i.test(secret.trim())) {
        throw new Error(`Set ${name} to a unique production secret of at least 32 characters`);
      }
    }
    if (config.jwtSecret === config.adminSecret) throw new Error('JWT_SECRET and ADMIN_SECRET must be different');
  }
  return config;
}


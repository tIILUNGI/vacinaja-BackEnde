import 'dotenv/config';

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  appUrl: process.env.APP_URL || 'http://localhost:3000',
  databasePath: process.env.DATABASE_PATH || 'vacina_ja.db',
  corsOrigins: (process.env.CORS_ORIGIN || 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  sessionSecret: process.env.SESSION_SECRET || 'altere-esta-chave-em-producao',
  adminDefaultPassword: process.env.ADMIN_DEFAULT_PASSWORD || 'admin123',
  enfermeiroDefaultPassword: process.env.ENFERMEIRO_DEFAULT_PASSWORD || 'pav123',
  exposeResetPassword: process.env.EXPOSE_RESET_PASSWORD === 'true',
  geminiApiKey: process.env.GEMINI_API_KEY || '',

  // Consulta automatica de dados por BI/NIF (AGT / fornecedor autorizado).
  // O BI de pessoa singular angolana funciona como NIF.
  // Sem URL configurada, a API responde com "preenchimento manual".
  nifLookupUrl: process.env.NIF_LOOKUP_API_URL || '',
  nifLookupApiKey: process.env.NIF_LOOKUP_API_KEY || '',
  nifLookupTimeoutMs: parseInt(process.env.NIF_LOOKUP_TIMEOUT_MS || '7000', 10),
  nifLookupProvider: process.env.NIF_LOOKUP_PROVIDER || 'auto',

  // PostgreSQL (Render). Se DATABASE_URL estiver definido, usa Postgres.
  databaseUrl: process.env.DATABASE_URL || '',
  databaseSsl: process.env.DATABASE_SSL === 'true' || (process.env.DATABASE_URL || '').includes('render.com'),

  isProduction: (process.env.NODE_ENV || 'development') === 'production',
};

if (env.isProduction && env.sessionSecret === 'altere-esta-chave-em-producao') {
  console.warn('[SEGURANCA] Defina SESSION_SECRET com um valor forte em producao.');
}

if (env.isProduction && (env.adminDefaultPassword === 'admin123' || env.enfermeiroDefaultPassword === 'pav123')) {
  console.warn('[SEGURANCA] Altere ADMIN_DEFAULT_PASSWORD e ENFERMEIRO_DEFAULT_PASSWORD antes de ir para producao.');
}

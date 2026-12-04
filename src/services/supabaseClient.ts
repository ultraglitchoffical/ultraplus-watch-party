import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getEnvironment } from '../config/environment.js';

let cachedClient: SupabaseClient | null = null;
let cachedSignature = '';

export interface SupabasePersistenceStatus {
  enabled: boolean;
  urlConfigured: boolean;
  serviceRoleConfigured: boolean;
  jwksConfigured: boolean;
  mode: 'supabase_postgres' | 'memory_or_redis_only';
  diagnostic?: string;
}

export function resetSupabaseClient(): void {
  cachedClient = null;
  cachedSignature = '';
}

export function getSupabasePersistenceStatus(): SupabasePersistenceStatus {
  const env = getEnvironment();
  const urlConfigured = Boolean(env.supabaseUrl);
  const serviceRoleConfigured = Boolean(env.supabaseServiceRoleKey);
  const jwksConfigured = Boolean(env.supabaseJwksUrl || env.supabaseJwtSecret);
  const enabled = urlConfigured && serviceRoleConfigured;

  let diagnostic: string | undefined;
  if (!urlConfigured && !serviceRoleConfigured) {
    diagnostic = 'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not configured on this Watch Party server.';
  } else if (!urlConfigured) {
    diagnostic = 'SUPABASE_URL is missing.';
  } else if (!serviceRoleConfigured) {
    diagnostic = 'SUPABASE_SERVICE_ROLE_KEY is missing; database persistence is inactive.';
  }

  return {
    enabled,
    urlConfigured,
    serviceRoleConfigured,
    jwksConfigured,
    mode: enabled ? 'supabase_postgres' : 'memory_or_redis_only',
    ...(diagnostic ? { diagnostic } : {})
  };
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  const env = getEnvironment();
  if (!env.supabaseUrl || !env.supabaseServiceRoleKey) {
    return null;
  }

  const signature = `${env.supabaseUrl}::${env.supabaseServiceRoleKey.length}`;
  if (!cachedClient || cachedSignature !== signature) {
    cachedClient = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });
    cachedSignature = signature;
  }

  return cachedClient;
}

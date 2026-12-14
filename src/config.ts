import path from 'node:path';
import dotenv from 'dotenv';

// Lê o arquivo .env da pasta do projeto (ou o caminho em ENV_FILE).
dotenv.config({ path: process.env.ENV_FILE || path.resolve(process.cwd(), '.env'), quiet: true });

export interface AccountConfig {
  /** Identificador curto usado nas ferramentas (ex.: "financeiro"). */
  id: string;
  /** Descrição livre para o Claude saber para que serve a conta. */
  label: string;
  /** Usuário IMAP (normalmente o endereço de e-mail completo). */
  user: string;
  password: string;
  host: string;
  port: number;
  secure: boolean;
}

export interface AppConfig {
  port: number;
  publicUrl: URL;
  mcpUrl: URL;
  authPassword: string;
  authSecret: string;
  staticToken?: string;
  allowedRedirectUris: string[];
  dataDir: string;
  trustProxy: string | number | boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  accounts: AccountConfig[];
}

const PLACEHOLDER = /^(TROQUE|COLOQUE|SUA_|SEU_|change[-_]?me)|seudominio/i;

function env(name: string, fallback?: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return value.trim();
}

function required(name: string, errors: string[], minLength = 1): string {
  const value = env(name);
  if (!value) {
    errors.push(`${name} não foi preenchido no .env`);
    return '';
  }
  if (PLACEHOLDER.test(value)) {
    errors.push(`${name} ainda está com o valor de exemplo`);
    return '';
  }
  if (value.length < minLength) {
    errors.push(`${name} precisa ter pelo menos ${minLength} caracteres`);
  }
  return value;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ['1', 'true', 'sim', 'yes', 'on'].includes(value.toLowerCase());
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Lê apenas as contas IMAP (usado também pelo script testar-contas). */
export function loadAccounts(errors: string[]): AccountConfig[] {
  const defaultHost = env('IMAP_HOST', 'email-ssl.com.br')!;
  const defaultPort = int(env('IMAP_PORT'), 993);
  const defaultSecure = bool(env('IMAP_SECURE'), true);

  const ids = (env('ACCOUNTS') || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (ids.length === 0) {
    errors.push('ACCOUNTS está vazio: liste as contas separadas por vírgula (ex.: ACCOUNTS=contato,financeiro)');
  }

  const accounts: AccountConfig[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!/^[a-z0-9_]+$/.test(id)) {
      errors.push(`Nome de conta inválido em ACCOUNTS: "${id}" (use só letras, números e _)`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`A conta "${id}" aparece duas vezes em ACCOUNTS`);
      continue;
    }
    seen.add(id);
    const p = `ACCOUNT_${id.toUpperCase()}_`;
    const user = required(`${p}USER`, errors);
    const password = required(`${p}PASSWORD`, errors);
    accounts.push({
      id,
      label: env(`${p}LABEL`, user || id)!,
      user,
      password,
      host: env(`${p}HOST`, defaultHost)!,
      port: int(env(`${p}PORT`), defaultPort),
      secure: bool(env(`${p}SECURE`), defaultSecure),
    });
  }
  return accounts;
}

export function loadConfig(): AppConfig {
  const errors: string[] = [];

  const domain = env('MCP_DOMAIN');
  const publicUrlRaw = env('PUBLIC_URL', domain ? `https://${domain}` : undefined);
  let publicUrl = new URL('http://localhost:3000');
  if (!publicUrlRaw) {
    errors.push('Preencha MCP_DOMAIN (ou PUBLIC_URL) no .env');
  } else if (PLACEHOLDER.test(publicUrlRaw)) {
    errors.push(`MCP_DOMAIN ainda está com o valor de exemplo (${publicUrlRaw})`);
  } else {
    try {
      publicUrl = new URL(publicUrlRaw.replace(/\/+$/, ''));
      const local = ['localhost', '127.0.0.1'].includes(publicUrl.hostname);
      if (publicUrl.protocol !== 'https:' && !local) {
        errors.push('PUBLIC_URL precisa começar com https:// (o app só conecta em servidores HTTPS)');
      }
    } catch {
      errors.push(`PUBLIC_URL inválida: ${publicUrlRaw}`);
    }
  }

  const authPassword = required('AUTH_PASSWORD', errors, 12);
  const authSecret = required('AUTH_SECRET', errors, 32);
  const staticToken = env('MCP_BEARER_TOKEN');
  if (staticToken && (PLACEHOLDER.test(staticToken) || staticToken.length < 32)) {
    errors.push('MCP_BEARER_TOKEN precisa ter pelo menos 32 caracteres (ou deixe em branco para não usar)');
  }

  const allowedRedirectUris = (
    env(
      'ALLOWED_REDIRECT_URIS',
      'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,http://localhost/callback,http://127.0.0.1/callback',
    ) as string
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const trustProxyRaw = env('TRUST_PROXY', '1')!;
  const trustProxy = /^\d+$/.test(trustProxyRaw)
    ? Number(trustProxyRaw)
    : ['true', 'false'].includes(trustProxyRaw)
      ? trustProxyRaw === 'true'
      : trustProxyRaw;

  const accounts = loadAccounts(errors);

  if (errors.length) {
    console.error('\nConfiguração incompleta no .env:\n  - ' + errors.join('\n  - ') + '\n');
    process.exit(1);
  }

  const base = publicUrl.toString().replace(/\/+$/, '');
  return {
    port: int(env('PORT'), 3000),
    publicUrl: new URL(base),
    mcpUrl: new URL(base + '/mcp'),
    authPassword,
    authSecret,
    staticToken: staticToken || undefined,
    allowedRedirectUris,
    dataDir: path.resolve(env('DATA_DIR', './data')!),
    trustProxy,
    accessTokenTtlSeconds: int(env('ACCESS_TOKEN_TTL_MINUTES'), 60) * 60,
    refreshTokenTtlSeconds: int(env('REFRESH_TOKEN_TTL_DAYS'), 30) * 86400,
    accounts,
  };
}

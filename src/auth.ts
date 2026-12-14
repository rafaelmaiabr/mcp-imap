import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AppConfig } from './config.js';

/*
 * Servidor OAuth de um único usuário, embutido no servidor MCP.
 *
 * - O app do Claude se registra sozinho (Dynamic Client Registration), só com os endereços de retorno
 *   permitidos em ALLOWED_REDIRECT_URIS.
 * - Na tela de autorização, você digita a AUTH_PASSWORD do .env. Sem ela, ninguém recebe token.
 * - Tokens de acesso são assinados com AUTH_SECRET (trocar a AUTH_SECRET derruba todos os acessos).
 * - Clientes registrados e refresh tokens ficam em DATA_DIR/oauth-state.json.
 */

interface StoredState {
  clients: Record<string, OAuthClientInformationFull>;
  refreshTokens: Record<string, { clientId: string; exp: number; resource?: string; scopes: string[] }>;
}

interface PendingCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  resource?: string;
  scopes: string[];
  exp: number;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function redirectAllowed(uri: string, allowed: string[]): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return allowed.some((a) => {
    if (a === uri) return true;
    try {
      const r = new URL(a);
      const loopback = ['localhost', '127.0.0.1'].includes(r.hostname);
      // Endereços locais (Claude Code) usam porta variável: compara sem a porta.
      return loopback && r.protocol === u.protocol && r.hostname === u.hostname && r.pathname === u.pathname;
    } catch {
      return false;
    }
  });
}

class FileStore {
  private file: string;
  state: StoredState = { clients: {}, refreshTokens: {} };

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'oauth-state.json');
    if (fs.existsSync(this.file)) {
      try {
        this.state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch {
        console.warn('Não consegui ler oauth-state.json; começando vazio.');
      }
    }
    this.state.clients ||= {};
    this.state.refreshTokens ||= {};
  }

  save() {
    const t = now();
    for (const [k, v] of Object.entries(this.state.refreshTokens)) if (v.exp < t) delete this.state.refreshTokens[k];
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  private store: FileStore;
  private codes = new Map<string, PendingCode>();
  private failures = new Map<string, { count: number; until: number }>();

  constructor(private cfg: AppConfig) {
    this.store = new FileStore(cfg.dataDir);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.store.state.clients[id],
      registerClient: (client) => {
        const uris = client.redirect_uris.map(String);
        const bad = uris.filter((u) => !redirectAllowed(u, this.cfg.allowedRedirectUris));
        if (bad.length) {
          throw new InvalidClientMetadataError(`redirect_uri não permitido: ${bad.join(', ')}`);
        }
        this.pruneClients();
        const full = { ...client, client_id: crypto.randomUUID(), client_id_issued_at: now() } as OAuthClientInformationFull;
        this.store.state.clients[full.client_id] = full;
        this.store.save();
        return full;
      },
    };
  }

  // ---------- Tela de autorização (pede a AUTH_PASSWORD) ----------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const req = res.req as Request;
    const ip = req.ip || 'desconhecido';
    const form = (req.method === 'POST' ? req.body : {}) as Record<string, string>;
    let error = '';

    const lock = this.failures.get(ip);
    if (lock && lock.until > Date.now()) {
      error = 'Muitas tentativas erradas. Espere 15 minutos.';
    } else if (req.method === 'POST' && typeof form.senha === 'string') {
      if (form.acao === 'negar') {
        const u = new URL(params.redirectUri);
        u.searchParams.set('error', 'access_denied');
        if (params.state) u.searchParams.set('state', params.state);
        res.redirect(302, u.toString());
        return;
      }
      if (safeEqual(form.senha, this.cfg.authPassword)) {
        this.failures.delete(ip);
        this.cleanupMemory();
        const code = b64url(crypto.randomBytes(32));
        this.codes.set(code, {
          clientId: client.client_id,
          codeChallenge: params.codeChallenge,
          redirectUri: params.redirectUri,
          resource: params.resource?.toString(),
          scopes: params.scopes || [],
          exp: now() + 300,
        });
        const u = new URL(params.redirectUri);
        u.searchParams.set('code', code);
        if (params.state) u.searchParams.set('state', params.state);
        res.redirect(302, u.toString());
        return;
      }
      const f = this.failures.get(ip) || { count: 0, until: 0 };
      f.count++;
      if (f.count >= 5) {
        f.until = Date.now() + 15 * 60_000;
        f.count = 0;
      }
      this.failures.set(ip, f);
      error = 'Senha incorreta.';
    }

    // Repassa todos os parâmetros originais do pedido no formulário.
    const original = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
    const hidden = Object.entries(original)
      .filter(([k, v]) => !['senha', 'acao'].includes(k) && typeof v === 'string')
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v as string)}">`)
      .join('\n');
    const destino = escapeHtml(new URL(params.redirectUri).host);
    const nome = escapeHtml(client.client_name || 'Cliente MCP');

    res.status(error ? 401 : 200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    res.send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autorizar acesso aos e-mails</title>
<style>
body{font-family:system-ui,sans-serif;background:#f4f4f5;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{background:#fff;padding:28px;border-radius:12px;max-width:380px;width:90%;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 12px}p{color:#444;line-height:1.4}
input[type=password]{width:100%;padding:10px;font-size:16px;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}
.row{display:flex;gap:8px;margin-top:16px}button{flex:1;padding:10px;font-size:15px;border-radius:8px;border:0;cursor:pointer}
.ok{background:#1d4ed8;color:#fff}.no{background:#e4e4e7}.err{color:#b91c1c}
</style></head><body><main>
<h1>Autorizar acesso aos e-mails</h1>
<p><b>${nome}</b> quer ler os e-mails da H1 Internet configurados neste servidor (somente leitura).</p>
<p>Depois de autorizar, você volta para: <b>${destino}</b></p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" autocomplete="off">
${hidden}
<label>Senha de acesso (AUTH_PASSWORD)<br><input type="password" name="senha" autofocus required></label>
<div class="row"><button class="no" name="acao" value="negar" formnovalidate>Negar</button>
<button class="ok" name="acao" value="autorizar">Autorizar</button></div>
</form></main></body></html>`);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.codes.get(code);
    if (!c || c.clientId !== client.client_id || c.exp < now()) throw new InvalidGrantError('Código inválido ou expirado');
    return c.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const c = this.codes.get(code);
    this.codes.delete(code); // uso único
    if (!c || c.clientId !== client.client_id || c.exp < now()) throw new InvalidGrantError('Código inválido ou expirado');
    if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri diferente do pedido');
    const res = resource?.toString() || c.resource;
    this.checkResource(res);
    return this.issueTokens(client.client_id, c.scopes, res);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const id = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const stored = this.store.state.refreshTokens[id];
    if (!stored || stored.clientId !== client.client_id || stored.exp < now()) {
      throw new InvalidGrantError('Refresh token inválido ou expirado');
    }
    delete this.store.state.refreshTokens[id]; // rotação: o antigo deixa de valer
    const res = resource?.toString() || stored.resource;
    this.checkResource(res);
    return this.issueTokens(client.client_id, scopes?.length ? scopes : stored.scopes, res);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    // 1) Token fixo opcional (MCP_BEARER_TOKEN), para clientes que mandam cabeçalho Authorization.
    if (this.cfg.staticToken && safeEqual(token, this.cfg.staticToken)) {
      return { token, clientId: 'token-fixo', scopes: [], resource: this.cfg.mcpUrl, expiresAt: now() + 3600 };
    }
    // 2) Token emitido pelo fluxo OAuth.
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') throw new InvalidTokenError('Token inválido');
    const expected = this.sign(`${parts[0]}.${parts[1]}`);
    if (!safeEqual(parts[2], expected)) throw new InvalidTokenError('Token inválido');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload.typ !== 'access' || payload.exp < now()) throw new InvalidTokenError('Token expirado');
    return {
      token,
      clientId: payload.cid,
      scopes: payload.scp || [],
      expiresAt: payload.exp,
      resource: payload.res ? new URL(payload.res) : undefined,
    };
  }

  // ---------- auxiliares ----------

  /** Mantém o registro de clientes pequeno: acima do limite, descarta os mais antigos sem refresh token ativo. */
  private pruneClients() {
    const MAX_CLIENTS = 100;
    const clients = this.store.state.clients;
    if (Object.keys(clients).length < MAX_CLIENTS) return;
    const active = new Set(Object.values(this.store.state.refreshTokens).map((r) => r.clientId));
    const idle = Object.values(clients)
      .filter((c) => !active.has(c.client_id))
      .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0));
    for (const c of idle.slice(0, Math.max(1, idle.length - MAX_CLIENTS / 2))) delete clients[c.client_id];
    if (Object.keys(clients).length >= MAX_CLIENTS) {
      throw new InvalidClientMetadataError('Limite de clientes registrados atingido');
    }
  }

  private cleanupMemory() {
    const t = now();
    for (const [k, v] of this.codes) if (v.exp < t) this.codes.delete(k);
    for (const [k, v] of this.failures) if (v.until < Date.now() && v.count === 0) this.failures.delete(k);
  }

  private checkResource(res?: string) {
    if (!res) return;
    const norm = (s: string) => s.replace(/#.*$/, '').replace(/\/$/, '');
    if (norm(res) !== norm(this.cfg.mcpUrl.toString()) && norm(res) !== norm(this.cfg.publicUrl.toString())) {
      throw new InvalidGrantError(`resource não pertence a este servidor: ${res}`);
    }
  }

  private sign(data: string): string {
    return crypto.createHmac('sha256', this.cfg.authSecret).update(data).digest('base64url');
  }

  private issueTokens(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const exp = now() + this.cfg.accessTokenTtlSeconds;
    const body = b64url(JSON.stringify({ typ: 'access', cid: clientId, scp: scopes, exp, res: resource || this.cfg.mcpUrl.toString(), jti: crypto.randomUUID() }));
    const accessToken = `v1.${body}.${this.sign(`v1.${body}`)}`;

    const refreshToken = b64url(crypto.randomBytes(32));
    this.store.state.refreshTokens[crypto.createHash('sha256').update(refreshToken).digest('hex')] = {
      clientId,
      exp: now() + this.cfg.refreshTokenTtlSeconds,
      resource,
      scopes,
    };
    this.store.save();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.cfg.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    };
  }
}

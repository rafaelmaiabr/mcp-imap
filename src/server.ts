import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { SingleUserOAuthProvider } from './auth.js';
import { buildMcpServer } from './tools.js';

const cfg = loadConfig();
const provider = new SingleUserOAuthProvider(cfg);

const app = express();
app.set('trust proxy', cfg.trustProxy);
app.disable('x-powered-by');

// Cabeçalhos de segurança em todas as respostas (a tela de login define a própria CSP, mais estrita).
app.use((_req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/** Limite simples de requisições por IP, em memória. */
function rateLimit(max: number, windowMs: number): express.RequestHandler {
  const hits = new Map<string, { count: number; reset: number }>();
  setInterval(() => {
    const t = Date.now();
    for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
  }, 60_000).unref();
  return (req, res, next) => {
    const key = req.ip || 'desconhecido';
    const t = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < t) {
      hits.set(key, { count: 1, reset: t + windowMs });
      return next();
    }
    if (++h.count > max) {
      res.setHeader('Retry-After', Math.ceil((h.reset - t) / 1000));
      res.status(429).json({ error: 'too_many_requests' });
      return;
    }
    next();
  };
}

// Endpoints OAuth: /authorize, /token, /register, /revoke e os /.well-known de descoberta.
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: cfg.publicUrl,
    resourceServerUrl: cfg.mcpUrl,
    resourceName: 'E-mails H1 Internet (IMAP)',
  }),
);

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

const auth = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(cfg.mcpUrl),
  expectedResource: cfg.mcpUrl,
});

// MCP via Streamable HTTP, sem sessão (cada requisição é independente).
app.post('/mcp', rateLimit(120, 60_000), auth, express.json({ limit: '1mb' }), async (req, res) => {
  const server = buildMcpServer(cfg.accounts);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('Erro no /mcp:', err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Erro interno' }, id: null });
    }
  }
});

const methodNotAllowed: express.RequestHandler = (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Método não permitido' }, id: null });
};
app.get('/mcp', auth, methodNotAllowed);
app.delete('/mcp', auth, methodNotAllowed);

app.listen(cfg.port, () => {
  console.log(`Servidor MCP IMAP ouvindo na porta ${cfg.port}`);
  console.log(`Endereço para colocar no app: ${cfg.mcpUrl}`);
  console.log(`Contas: ${cfg.accounts.map((a) => a.id).join(', ')}`);
  if (cfg.staticToken) console.log('Token fixo (MCP_BEARER_TOKEN) ativado.');
});

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { PDFParse } from 'pdf-parse';
import type { AccountConfig } from './config.js';
import { errorMessage, getAttachment, listFolders, readMessage, searchMessages } from './imap.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const MAX_INLINE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT = 60_000;

function json(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  // As mensagens de erro do IMAP não incluem a senha.
  return { isError: true, content: [{ type: 'text', text: `Erro: ${errorMessage(err)}` }] };
}

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use o formato AAAA-MM-DD')
  .optional();

export function buildMcpServer(accounts: AccountConfig[]): McpServer {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const ids = accounts.map((a) => a.id) as [string, ...string[]];
  const accountParam = z.enum(ids).describe(`Conta de e-mail. Contas disponíveis: ${ids.join(', ')}`);
  const folderParam = z.string().default('INBOX').describe('Pasta IMAP (padrão INBOX). Veja listar_pastas.');
  const get = (id: string) => byId.get(id)!;

  const server = new McpServer(
    { name: 'h1-imap', version: '1.0.0' },
    {
      instructions:
        'Acesso somente leitura às caixas de e-mail IMAP da H1 Internet (Locaweb). ' +
        'Use listar_contas para ver as contas, buscar_emails para achar mensagens, ler_email para abrir uma ' +
        'e ler_anexo para ler anexos como boletos em PDF. Nada é apagado, movido, enviado ou marcado como lido.',
    },
  );

  server.registerTool(
    'listar_contas',
    {
      title: 'Listar contas de e-mail',
      description: 'Lista as contas de e-mail configuradas no servidor (sem senhas).',
      inputSchema: {},
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async () =>
      json(accounts.map((a) => ({ conta: a.id, descricao: a.label, usuario: a.user, servidor: `${a.host}:${a.port}` }))),
  );

  server.registerTool(
    'listar_pastas',
    {
      title: 'Listar pastas',
      description: 'Lista as pastas (caixas) de uma conta, com total de mensagens e não lidas.',
      inputSchema: { conta: accountParam },
      annotations: READ_ONLY,
    },
    async ({ conta }) => {
      try {
        return json(await listFolders(get(conta)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'buscar_emails',
    {
      title: 'Buscar e-mails',
      description:
        'Busca mensagens numa pasta, das mais novas para as mais antigas. Todos os filtros são opcionais; ' +
        'sem filtros, traz as mais recentes. Devolve o UID de cada mensagem para usar em ler_email.',
      inputSchema: {
        conta: accountParam,
        pasta: folderParam,
        remetente: z.string().optional().describe('Parte do endereço ou nome de quem enviou'),
        destinatario: z.string().optional().describe('Parte do endereço de quem recebeu'),
        assunto: z.string().optional().describe('Parte do assunto'),
        texto: z.string().optional().describe('Palavra ou trecho no corpo ou cabeçalhos'),
        desde: date.describe('Recebidas a partir desta data (AAAA-MM-DD)'),
        antes_de: date.describe('Recebidas antes desta data (AAAA-MM-DD)'),
        somente_nao_lidas: z.boolean().default(false),
        limite: z.number().int().min(1).max(100).default(20),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      try {
        return json(
          await searchMessages(get(a.conta), {
            folder: a.pasta,
            from: a.remetente,
            to: a.destinatario,
            subject: a.assunto,
            text: a.texto,
            since: a.desde,
            before: a.antes_de,
            unreadOnly: a.somente_nao_lidas,
            limit: a.limite,
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'ler_email',
    {
      title: 'Ler e-mail',
      description:
        'Abre uma mensagem pelo UID: cabeçalhos, texto do corpo e lista de anexos (com índice para ler_anexo). ' +
        'Não marca a mensagem como lida.',
      inputSchema: {
        conta: accountParam,
        pasta: folderParam,
        uid: z.number().int().positive(),
        max_caracteres: z.number().int().min(500).max(200_000).default(20_000),
      },
      annotations: READ_ONLY,
    },
    async ({ conta, pasta, uid, max_caracteres }) => {
      try {
        return json(await readMessage(get(conta), pasta, uid, max_caracteres));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'ler_anexo',
    {
      title: 'Ler anexo',
      description:
        'Lê um anexo de uma mensagem pelo índice mostrado em ler_email. PDF (como boletos) vem como texto extraído; ' +
        'imagens vêm como imagem; arquivos de texto vêm como texto. Use incluir_arquivo=true para receber também o ' +
        'arquivo original. Boletos protegidos por senha aceitam senha_pdf.',
      inputSchema: {
        conta: accountParam,
        pasta: folderParam,
        uid: z.number().int().positive(),
        indice: z.number().int().min(0).describe('Índice do anexo (campo "indice" em ler_email)'),
        incluir_arquivo: z.boolean().default(false),
        senha_pdf: z.string().optional().describe('Senha do PDF, se o arquivo for protegido'),
      },
      annotations: READ_ONLY,
    },
    async ({ conta, pasta, uid, indice, incluir_arquivo, senha_pdf }) => {
      try {
        const att = await getAttachment(get(conta), pasta, uid, indice);
        const header = { nome: att.nome, tipo: att.tipo, tamanho_kb: Math.round(att.conteudo.length / 1024) };
        const content: CallToolResult['content'] = [];
        const isPdf = att.tipo === 'application/pdf' || att.nome.toLowerCase().endsWith('.pdf');
        const fileUri = `imap://${conta}/${encodeURIComponent(pasta)}/${uid}/${indice}/${encodeURIComponent(att.nome)}`;

        if (isPdf) {
          const parser = new PDFParse({ data: att.conteudo, password: senha_pdf });
          try {
            const result = await parser.getText();
            const text = result.text.trim();
            content.push({
              type: 'text',
              text:
                JSON.stringify({ ...header, paginas: result.total }, null, 2) +
                '\n\n--- Texto do PDF ---\n' +
                (text ? text.slice(0, MAX_ATTACHMENT_TEXT) : '(o PDF não tem texto; pode ser uma imagem escaneada)') +
                (text.length > MAX_ATTACHMENT_TEXT ? '\n[texto cortado]' : ''),
            });
          } finally {
            await parser.destroy();
          }
        } else if (att.tipo.startsWith('image/') && att.conteudo.length <= MAX_INLINE_FILE_BYTES) {
          content.push({ type: 'text', text: JSON.stringify(header, null, 2) });
          content.push({ type: 'image', data: att.conteudo.toString('base64'), mimeType: att.tipo });
        } else if (/^text\/|json|xml|csv/.test(att.tipo)) {
          const text = att.conteudo.toString('utf8');
          content.push({
            type: 'text',
            text: JSON.stringify(header, null, 2) + '\n\n' + text.slice(0, MAX_ATTACHMENT_TEXT),
          });
        } else {
          content.push({
            type: 'text',
            text:
              JSON.stringify(header, null, 2) +
              '\n\nEste tipo de arquivo não é convertido em texto. Use incluir_arquivo=true para receber o arquivo.',
          });
        }

        if (incluir_arquivo) {
          if (att.conteudo.length > MAX_INLINE_FILE_BYTES) {
            content.push({ type: 'text', text: `Arquivo grande demais para enviar (limite ${MAX_INLINE_FILE_BYTES / 1048576} MB).` });
          } else {
            content.push({
              type: 'resource',
              resource: { uri: fileUri, mimeType: att.tipo, blob: att.conteudo.toString('base64') },
            });
          }
        }
        return { content };
      } catch (e) {
        const msg = errorMessage(e);
        if (/password/i.test(msg) && !/LOGIN/i.test(msg)) return fail('O PDF é protegido por senha. Informe senha_pdf.');
        return fail(e);
      }
    },
  );

  return server;
}

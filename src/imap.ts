import { ImapFlow, type SearchObject, type MessageStructureObject } from 'imapflow';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import type { AccountConfig } from './config.js';

/** Mensagem de erro legível, incluindo a resposta do servidor IMAP quando houver. */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { responseText?: string; authenticationFailed?: boolean; code?: string };
  if (e.authenticationFailed) return `Login recusado pelo servidor IMAP (usuário ou senha errados): ${e.responseText || e.message}`;
  if (e.responseText) return `${e.message}: ${e.responseText}`;
  if (e.code) return `${e.message} (${e.code})`;
  return e.message;
}

const MAX_MESSAGE_BYTES = 30 * 1024 * 1024; // não baixa mensagens acima de 30 MB

function client(account: AccountConfig): ImapFlow {
  return new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.secure,
    auth: { user: account.user, pass: account.password },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
}

/** Abre uma conexão, executa a função e sempre fecha a conexão no fim. */
export async function withImap<T>(account: AccountConfig, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const c = client(account);
  c.on('error', () => {
    /* erros de socket são tratados pelo await abaixo */
  });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => c.close());
  }
}

/** Abre a pasta em modo somente leitura (EXAMINE): nada é marcado como lido. */
async function withFolder<T>(account: AccountConfig, folder: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      return await fn(c);
    } finally {
      lock.release();
    }
  });
}

export async function testLogin(account: AccountConfig): Promise<void> {
  await withImap(account, async () => undefined);
}

export async function listFolders(account: AccountConfig) {
  return withImap(account, async (c) => {
    const folders = await c.list({ statusQuery: { messages: true, unseen: true } });
    return folders.map((f) => ({
      path: f.path,
      nome: f.name,
      uso_especial: f.specialUse || null,
      mensagens: f.status?.messages ?? null,
      nao_lidas: f.status?.unseen ?? null,
    }));
  });
}

function addr(list?: { name?: string; address?: string }[]): string {
  return (list || [])
    .map((a) => (a.name ? `${a.name} <${a.address ?? ''}>` : a.address ?? ''))
    .filter(Boolean)
    .join(', ');
}

function countAttachments(node?: MessageStructureObject): number {
  if (!node) return 0;
  let n = 0;
  if (node.disposition === 'attachment' || (node.dispositionParameters?.filename && node.disposition !== 'inline')) n++;
  else if (node.type && /^application\//i.test(node.type) && !node.childNodes) n++;
  for (const child of node.childNodes || []) n += countAttachments(child);
  return n;
}

export interface SearchParams {
  folder: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unreadOnly?: boolean;
  limit: number;
}

export async function searchMessages(account: AccountConfig, p: SearchParams) {
  return withFolder(account, p.folder, async (c) => {
    const query: SearchObject = {};
    if (p.from) query.from = p.from;
    if (p.to) query.to = p.to;
    if (p.subject) query.subject = p.subject;
    if (p.text) query.text = p.text;
    if (p.since) query.since = new Date(p.since + 'T00:00:00');
    if (p.before) query.before = new Date(p.before + 'T00:00:00');
    if (p.unreadOnly) query.seen = false;
    if (Object.keys(query).length === 0) query.all = true;

    const uids = (await c.search(query, { uid: true })) || [];
    const total = uids.length;
    const selected = [...uids].sort((a, b) => b - a).slice(0, p.limit);
    if (selected.length === 0) return { total: 0, mensagens: [] };

    const messages = await c.fetchAll(
      selected.join(','),
      { uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true },
      { uid: true },
    );
    const items = messages
      .sort((a, b) => b.uid - a.uid)
      .map((m) => ({
        uid: m.uid,
        data: (m.envelope?.date || m.internalDate || null) as Date | string | null,
        de: addr(m.envelope?.from),
        para: addr(m.envelope?.to),
        assunto: m.envelope?.subject || '(sem assunto)',
        lida: m.flags?.has('\\Seen') ?? false,
        anexos: countAttachments(m.bodyStructure),
        tamanho_kb: m.size ? Math.round(m.size / 1024) : null,
      }));
    return { total, mostrando: items.length, mensagens: items };
  });
}

async function fetchParsed(account: AccountConfig, folder: string, uid: number): Promise<ParsedMail> {
  return withFolder(account, folder, async (c) => {
    const meta = await c.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
    if (!meta) throw new Error(`Mensagem UID ${uid} não encontrada na pasta ${folder}`);
    if (meta.size && meta.size > MAX_MESSAGE_BYTES) {
      throw new Error(`Mensagem muito grande (${Math.round(meta.size / 1048576)} MB); limite de ${MAX_MESSAGE_BYTES / 1048576} MB`);
    }
    // "source" usa BODY.PEEK[], então a mensagem continua como não lida.
    const msg = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    if (!msg || !msg.source) throw new Error(`Não consegui baixar a mensagem UID ${uid}`);
    return simpleParser(msg.source);
  });
}

function addrText(a?: AddressObject | AddressObject[]): string {
  if (!a) return '';
  return (Array.isArray(a) ? a : [a]).map((x) => x.text).join(', ');
}

export function attachmentSummary(mail: ParsedMail) {
  return mail.attachments.map((a, i) => ({
    indice: i,
    nome: a.filename || `anexo-${i}`,
    tipo: a.contentType,
    tamanho_kb: Math.round(a.size / 1024),
    inline: a.contentDisposition === 'inline',
  }));
}

export async function readMessage(account: AccountConfig, folder: string, uid: number, maxChars: number) {
  const mail = await fetchParsed(account, folder, uid);
  let body = mail.text?.trim() || '';
  if (!body && typeof mail.html === 'string') {
    body = mail.html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const truncated = body.length > maxChars;
  return {
    uid,
    pasta: folder,
    data: mail.date || null,
    de: addrText(mail.from),
    para: addrText(mail.to),
    cc: addrText(mail.cc),
    responder_para: addrText(mail.replyTo),
    assunto: mail.subject || '(sem assunto)',
    message_id: mail.messageId || null,
    texto: truncated ? body.slice(0, maxChars) : body,
    texto_cortado: truncated,
    tamanho_texto: body.length,
    anexos: attachmentSummary(mail),
  };
}

export async function getAttachment(account: AccountConfig, folder: string, uid: number, index: number) {
  const mail = await fetchParsed(account, folder, uid);
  const att = mail.attachments[index];
  if (!att) {
    throw new Error(`Anexo ${index} não existe nessa mensagem. Anexos: ${JSON.stringify(attachmentSummary(mail))}`);
  }
  return {
    nome: att.filename || `anexo-${index}`,
    tipo: (att.contentType || 'application/octet-stream').toLowerCase(),
    conteudo: att.content as Buffer,
  };
}

// Testa o login IMAP de cada conta do .env e mostra quantas mensagens há na INBOX.
// Uso: npm run testar-contas
import { loadAccounts } from './config.js';
import { errorMessage, listFolders } from './imap.js';

const errors: string[] = [];
const accounts = loadAccounts(errors);
if (errors.length) {
  console.error('Configuração incompleta no .env:\n  - ' + errors.join('\n  - '));
  process.exit(1);
}

let ok = 0;
for (const a of accounts) {
  process.stdout.write(`${a.id} (${a.user} em ${a.host}:${a.port}) ... `);
  try {
    const folders = await listFolders(a);
    const inbox = folders.find((f) => f.path.toUpperCase() === 'INBOX');
    console.log(`OK, ${folders.length} pastas, INBOX com ${inbox?.mensagens ?? '?'} mensagens (${inbox?.nao_lidas ?? '?'} não lidas)`);
    ok++;
  } catch (e) {
    console.log(`FALHOU: ${errorMessage(e)}`);
  }
}
console.log(`\n${ok} de ${accounts.length} contas funcionando.`);
process.exit(ok === accounts.length ? 0 : 1);

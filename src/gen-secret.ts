// Gera valores aleatórios para AUTH_SECRET, AUTH_PASSWORD e MCP_BEARER_TOKEN.
// Uso: npm run gerar-segredo
import crypto from 'node:crypto';

console.log('Copie para o seu .env:\n');
console.log(`AUTH_SECRET=${crypto.randomBytes(48).toString('base64url')}`);
console.log(`AUTH_PASSWORD=${crypto.randomBytes(15).toString('base64url')}`);
console.log(`MCP_BEARER_TOKEN=${crypto.randomBytes(32).toString('base64url')}`);

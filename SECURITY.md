# Política de segurança

## Reportar uma vulnerabilidade

Não abra uma issue pública. Use **Security > Report a vulnerability** neste repositório
(relatório privado do GitHub).

## O que este projeto garante

- Somente leitura: as pastas são abertas com IMAP `EXAMINE` e o corpo é baixado com `BODY.PEEK`.
- Todo acesso a `/mcp` exige token OAuth (PKCE) emitido depois da `AUTH_PASSWORD`.
- Segredos ficam só no `.env` (fora do Git e fora da imagem Docker).

## Boas práticas ao hospedar

- Use `AUTH_PASSWORD` e `AUTH_SECRET` aleatórios (`npm run gerar-segredo`).
- Use uma senha de aplicativo para a caixa de e-mail quando o provedor oferecer.
- `chmod 600 .env`, firewall liberando só 22, 80 e 443, SSH apenas com chave.
- Se suspeitar de vazamento: troque `AUTH_SECRET` (derruba todos os acessos), a `AUTH_PASSWORD` e as senhas das caixas.

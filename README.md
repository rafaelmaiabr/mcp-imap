# Servidor MCP IMAP (H1 Internet)

Servidor MCP que deixa o Claude **ler** os e-mails das contas IMAP da Locaweb (ou de qualquer outro provedor IMAP).
Ele é **somente leitura**: não apaga, não move, não envia e não marca nada como lido.

Feito em Node.js + TypeScript com o SDK oficial do MCP (`@modelcontextprotocol/sdk`), `imapflow` (IMAP),
`mailparser` (leitura das mensagens) e `pdf-parse` (texto de boletos em PDF).

## Ferramentas que o Claude recebe

| Ferramenta | O que faz |
|---|---|
| `listar_contas` | Mostra as contas configuradas (sem senhas) |
| `listar_pastas` | Pastas de uma conta, com total de mensagens e não lidas |
| `buscar_emails` | Busca por remetente, destinatário, assunto, texto, período e não lidas (mais novas primeiro) |
| `ler_email` | Abre uma mensagem: cabeçalhos, texto e lista de anexos |
| `ler_anexo` | Lê um anexo: PDF vira texto (boletos, inclusive com senha), imagens e textos também; opcionalmente devolve o arquivo |

## Arquivos

```
.env.example         modelo de configuração (copie para .env e preencha; NUNCA publique o .env)
src/                 código do servidor
Dockerfile           imagem do servidor
docker-compose.yml   servidor + Caddy (HTTPS automático)
Caddyfile            configuração do Caddy
package.json         dependências e comandos
```

## Como o acesso é protegido

O app do Claude só conecta em servidores **HTTPS** e faz login por **OAuth**. Este servidor já traz um OAuth
simples embutido, de um usuário só:

1. Quando você adiciona o conector no app, abre uma tela **"Autorizar acesso aos e-mails"**.
2. Você digita a `AUTH_PASSWORD` do `.env` e clica em **Autorizar**.
3. O app recebe um token que vale 60 minutos e se renova sozinho por até 30 dias de uso.

Sem a senha ninguém lê nada. Depois de 5 senhas erradas, o endereço fica bloqueado por 15 minutos.
Para derrubar todos os acessos na hora, troque a `AUTH_SECRET` e reinicie.

Também existe o `MCP_BEARER_TOKEN` (opcional), um token fixo para clientes que mandam o cabeçalho
`Authorization: Bearer ...`, como o Claude Code. O formulário de conector do app só aceita cabeçalho fixo
para algumas organizações (recurso em teste), por isso o caminho principal é o login com senha.
Nunca coloque token no endereço (`?token=`): endereços ficam gravados em logs.

## 1. Preencher o `.env`

1. Gere valores aleatórios (depois de instalar, passo 2) com `npm run gerar-segredo`, ou use um gerador de
   senhas. Copie para `AUTH_PASSWORD` e `AUTH_SECRET`.
2. Em `MCP_DOMAIN`, coloque o subdomínio que vai apontar para o servidor, por exemplo `mcp.seudominio.com.br`.
3. Em `ACCOUNTS`, liste os apelidos das contas (ex.: `contato,financeiro,suporte`) e preencha um bloco
   `ACCOUNT_<APELIDO>_USER / _PASSWORD / _LABEL` para cada uma.
4. Coloque as senhas entre aspas simples: `'minha#senha$1'`.

Servidor IMAP da Locaweb (central de ajuda da Locaweb): entrada `email-ssl.com.br`, porta `993`, SSL/TLS.
Já está como padrão no `.env`. Uma conta de outro provedor pode ter `_HOST`, `_PORT` e `_SECURE` próprios.

O servidor não liga enquanto houver valores de exemplo (`TROQUE_...` ou `seudominio`) e mostra o que falta.

## 2. Testar as contas no Windows (opcional, mas recomendado)

Precisa do Node.js 20 ou mais novo (https://nodejs.org). No PowerShell:

```powershell
cd mcp-imap
npm install
npm run build
npm run testar-contas
```

Saída esperada: `contato (...) ... OK, 12 pastas, INBOX com 340 mensagens (5 não lidas)`.
Se aparecer `Login recusado`, confira usuário e senha daquela conta.

Rodar no próprio PC (`npm start`) serve só para teste: o app do Claude não alcança o seu computador.
Para usar no app, o servidor precisa estar num lugar sempre ligado e com HTTPS (passo 3).

## 3. Subir numa VPS com Docker (HTTPS automático)

Serve qualquer VPS Linux com Docker (Locaweb, Hostinger, DigitalOcean, AWS Lightsail etc.).

1. No DNS do seu domínio, crie um registro **A** de `mcp` (ou o nome que escolheu) apontando para o IP da VPS.
2. Libere as portas **80** e **443** no firewall da VPS.
3. Na VPS, clone o repositório: `git clone https://github.com/rafaelmaiabr/mcp-imap.git ~/mcp-imap`, copie `.env.example` para `.env` e preencha.
   Não precisa copiar `node_modules` nem `dist`.
4. Na VPS:

```bash
cd ~/mcp-imap
docker compose up -d --build
docker compose logs -f mcp        # deve mostrar "Servidor MCP IMAP ouvindo na porta 3000"
docker compose exec mcp node dist/check-accounts.js   # testa o login das contas
```

O Caddy pede o certificado HTTPS sozinho na primeira vez (leva alguns segundos).
Teste no navegador: `https://SEU_DOMINIO/health` deve mostrar `{"ok":true}`.

Proteja o `.env` na VPS: `chmod 600 .env`.

## 4. Conectar no app

1. No app, abra **Configurações > Plugins** (ou **Conexões**, se aparecer assim).
2. No fim da página, use **Add custom connector** (Adicionar conector personalizado).
3. Nome: `E-mails H1`. URL: `https://SEU_DOMINIO/mcp`.
4. Deixe os campos de OAuth (Client ID e Secret) em branco: o app se registra sozinho.
5. Clique em conectar. Abre a tela **Autorizar acesso aos e-mails**: digite a `AUTH_PASSWORD` e clique em **Autorizar**.
6. Pronto. Peça, por exemplo: "veja os boletos que chegaram no financeiro esta semana".

Claude Code (opcional, usando o token fixo):

```bash
claude mcp add --transport http h1-imap https://SEU_DOMINIO/mcp --header "Authorization: Bearer SEU_MCP_BEARER_TOKEN"
```

## Adicionar ou remover contas

1. Edite o `.env` (adicione o apelido em `ACCOUNTS` e o bloco da conta, ou tire).
2. Reinicie: `docker compose restart mcp` (na VPS) ou pare e rode `npm start` de novo (no PC).

Não precisa reconectar no app.

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| Servidor não liga e lista "Configuração incompleta" | Preencha os itens listados no `.env` |
| `Login recusado pelo servidor IMAP` | Usuário ou senha da conta errados; o usuário é o e-mail completo |
| App diz que não alcança o servidor | Confira DNS, portas 80/443 e `https://SEU_DOMINIO/health` |
| Tela de senha diz "Muitas tentativas" | Espere 15 minutos |
| Quer desconectar tudo | Troque `AUTH_SECRET` e rode `docker compose restart mcp` |
| Esqueceu quais apps conectaram | Apague o volume de dados: `docker compose down` e `docker volume rm` do volume `..._mcp_data` |

## Segurança

- O `.env` tem as senhas dos e-mails: nunca o publique (já está no `.gitignore`). Veja também o `SECURITY.md`.
- O servidor abre as pastas em modo somente leitura (IMAP `EXAMINE`), então nada é alterado na caixa.
- Só são aceitos retornos de login para o app do Claude e para o Claude Code (`ALLOWED_REDIRECT_URIS`).
- Os registros de apps conectados ficam em `data/oauth-state.json` (no Docker, no volume `mcp_data`).

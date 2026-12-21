# bot-namorada

Bot em Node.js que conecta no seu WhatsApp pessoal (`whatsapp-web.js` + `LocalAuth`), responde apenas ao número configurado em `NUMERO_NAMORADA` usando a API do Gemini (`gemini-3-flash-preview`) com o histórico do dia inteiro (até 300 mensagens, configurável via `MAX_HISTORICO`), e oferece um painel web em `http://localhost:3000`.

## Como rodar

1. Instale as dependências (caso ainda não tenha instalado):

```bash
npm install
```

2. Crie o arquivo `.env` a partir do exemplo e preencha suas credenciais:

```bash
cp .env.example .env
```

No PowerShell:

```powershell
Copy-Item .env.example .env
```

Edite o `.env`:

```env
GEMINI_API_KEY=sua_chave_aqui
NUMERO_NAMORADA=5562999999999@c.us
```

3. Inicie o bot:

```bash
node index.js
```

4. Escaneie o QR Code exibido no terminal com o seu WhatsApp (a sessão fica salva localmente em `.wwebjs_auth/`).

5. Abra o painel web no navegador:

```text
http://localhost:3000
```

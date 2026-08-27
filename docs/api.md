# Callink · referência HTTP

Todas as rotas do servidor, agrupadas por quem as chama. Útil para depurar uma
jornada travada e para entender onde cada peça entra.

Quatro grupos, com regras de acesso diferentes:

| Grupo | Quem chama | Proteção |
|---|---|---|
| [Webhooks](#webhooks--chamados-pela-twilio) | Twilio | assinatura `X-Twilio-Signature` |
| [Web Chat](#web-chat--chamados-pelo-browser-do-cliente) | browser do cliente | token HMAC de migração |
| [Control Center](#control-center--somente-leitura) | Control Center, plugin do Flex | nenhuma — leitura, sem segredo |
| [Internos](#internos--só-localhost) | scripts locais | só `localhost` |

---

## Webhooks · chamados pela Twilio

Assinatura validada em **todos**, contra `PUBLIC_BASE_URL + originalUrl`. Se a
URL pública no `.env` não for exatamente a que a Twilio chamou, a validação
falha — é a causa nº 1 de webhook silencioso depois de trocar o túnel.

| Rota | Origem | Faz |
|---|---|---|
| `POST /webhooks/calllink/whatsapp` | Conversations Address do sender | Cria ou recupera a sessão, classifica a intenção, monta o resumo e envia o convite do canal seguinte. Responde `200` **antes** de processar — a Twilio não espera o bot |
| `POST /webhooks/calllink/web-conversation` | Conversation do Web Chat | Por onde a mensagem do **agente do Flex** chega e vira SSE para o browser. Sem esta rota o handoff seria só visual |
| `POST /voice/calllink/inbound` | TwiML App do sender | Chamada entrando. Recupera a jornada **pelo telefone de origem** e devolve `<Connect><ConversationRelay>` |
| `POST /voice/calllink/handoff` | `action` do `<Connect>` | Fim da etapa de IA. Devolve `<Enqueue>` na **mesma** chamada — nenhuma ligação nova é originada |
| `POST /voice/calllink/status` | status callback | Encerramento e limpeza |

Falha de assinatura numa rota de voz responde TwiML **falado**, nunca silêncio.
Ninguém deve ficar ouvindo o vazio porque um secret estava errado.

### WebSocket

```
wss://<PUBLIC_BASE_URL>/ws/calllink?<assinatura>
```

O ConversationRelay conecta aqui. Autenticado por HMAC do Auth Token na query,
TTL de 10 min, comparação com `timingSafeEqual`. Os `<Parameter>` do TwiML
carregam o `calllinkSessionId` — é o que liga a chamada à jornada do WhatsApp.

A saudação sai no evento `setup`, de `agent.greeting()`, e de nenhum outro
lugar. O TwiML **não** emite `welcomeGreeting`: ter duas fontes faz a pessoa
ouvir a mesma frase duas vezes.

---

## Web Chat · chamados pelo browser do cliente

O browser **nunca** fala com a Twilio. A Conversation é real, mas quem publica e
lê é o servidor — assim nenhum Access Token precisa ser emitido no frontend.

| Rota | Faz |
|---|---|
| `POST /api/calllink/web/session` | Troca o token do convite pela sessão. Duas verificações independentes: a assinatura HMAC (não foi forjado) e o nonce da sessão (é o token que mandamos, e ainda vale). Responde com o histórico e o contexto. `401` se inválido ou expirado |
| `POST /api/calllink/web/message` | Mensagem do cliente. Passa pelo gatilho determinístico de "quero falar com alguém" e pela IA. `404` se a sessão não existe |
| `GET /api/calllink/web/stream/:sessionId` | SSE. Entrega mensagens da IA e do agente humano. Keep-alive a cada 20s |

**Token de migração:** HMAC-SHA256, 30 min de validade, nonce por sessão.
Carrega apenas `sessionId.nonce.expiresAt` — nenhum dado pessoal viaja na URL.

---

## Control Center · somente leitura

Sem autenticação por escolha: nenhuma destas rotas devolve segredo. Se você
expuser esta porta para fora do seu ambiente, saiba que a timeline da demo fica
visível.

| Rota | Devolve |
|---|---|
| `GET /api/calllink/config` | Config pública. Passou por `publicConfig()`, que não exporta credencial nem telefone completo |
| `GET /api/calllink/scenario` | Cenário ativo e disponíveis |
| `POST /api/calllink/scenario` | Troca o cenário ativo. É o que o Control Center faz — sem editar `.env` nem reiniciar |
| `GET /api/calllink/sessions` | Últimas 20 sessões, mascaradas |
| `GET /api/calllink/sessions/:id` | Uma sessão + a jornada projetada |
| `GET /api/calllink/journeys` | Jornadas projetadas (`?limit=`, máx. 50) |
| `GET /api/calllink/events` | Timeline global (`?limit=`, máx. 200) |
| `GET /api/calllink/events/:sessionId` | Timeline de uma sessão |
| `GET /api/calllink/flex-status` | Workers, disponibilidade e tasks pendentes |
| `GET /api/calllink/readiness` | **Prontidão com evidência real da Twilio** — sender, Flex e template do CTA consultados ao vivo. É o que o Control Center pinta como READY/BLOCKED, nunca por inferência do frontend |
| `GET /api/calllink/flex-context/:sessionId` | Contexto da jornada para o agente. Telefone sempre **mascarado** |
| `GET /api/calllink/diagnostics/:callSid` | Quantas saudações uma chamada emitiu **e de onde**. Existe para provar a fonte única |
| `GET /api/calllink/task/:taskSid` | Atributos de uma task já criada |
| `GET /health` | Liveness |

`/api/calllink/flex-context/:sessionId` é o caminho de consulta manual do
contexto. O plugin do Flex **não** o usa: ele lê tudo dos atributos da task e
não faz nenhuma chamada de rede.

---

## Internos · só localhost

Respondem `403` para qualquer host que não seja `localhost` ou `127.0.0.1`.
Existem para os scripts, não para a demo.

| Rota | Faz |
|---|---|
| `POST /internal/calllink/simulate-inbound` | Simula uma mensagem de WhatsApp sem telefone. É como o smoke exercita a jornada sem gastar mensagem |
| `POST /internal/calllink/send-invitation` | Dispara um convite de verdade. Só a camada `--live` do smoke e o e2e chamam |
| `POST /internal/calllink/reset` | Limpa sessões, timeline e streams do processo. É o botão **Reset demo** do Control Center |

---

## Interfaces

| URL | O quê |
|---|---|
| `http://localhost:3000/calllink` | Control Center — operação e timeline |
| `http://localhost:3000/calllink/chat?t=<token>` | Web Chat do cliente |

---

## Depurando uma jornada travada

Na ordem em que costuma pagar:

```bash
curl -s localhost:3000/api/calllink/readiness | jq        # o ambiente está de pé?
curl -s localhost:3000/api/calllink/events | jq           # o que de fato aconteceu
curl -s localhost:3000/api/calllink/flex-status | jq      # tem agente Available?
curl -s localhost:3000/api/calllink/diagnostics/CA… | jq  # saudação dupla na voz
```

A timeline é a fonte da verdade: `events.js` é append-only e a UI **projeta**
esses eventos, sem guardar estado próprio. Se um evento não aconteceu, nada na
tela vai sugerir que aconteceu — o que a tela mostra, aconteceu.

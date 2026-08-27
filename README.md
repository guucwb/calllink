# Callink · demo de orquestração de canais

Prova uma tese específica:

> Um cliente começa a jornada no WhatsApp e, **sem perder contexto**, migra para
> outro canal — Web Chat ou voz via WhatsApp Business Calling — e depois é
> transferido para um atendimento humano no Flex.

Não é uma demo de produtos Twilio. É uma demo de **continuidade de contexto**.

```
Cenário 1   WhatsApp → convite → Web Chat → IA → pedido de humano → Flex
Cenário 2   WhatsApp → convite → WhatsApp Voice → ConversationRelay → IA
                                → pedido de humano → Flex (MESMA chamada)
```

O critério de aceite é um só: **o cliente não repete o problema**.

---

## Começando

**Instalando do zero**, numa máquina e numa conta Twilio novas:
👉 **[docs/setup.md](docs/setup.md)** — 40–60 min até o cenário 1 rodando.

**Operando uma instalação que já existe**, no dia da apresentação:
👉 **[RUNBOOK.md](RUNBOOK.md)**

O caminho curto, se o `.env` já está preenchido:

```bash
npm install
cp .env.example .env            # e preencha — o arquivo explica cada variável
npm run calllink:inventory      # snapshot do estado original (o provision exige)
npm run calllink:provision      # cria/aponta os recursos da demo (idempotente)
npm run dev                     # backend + WebSocket na mesma porta
npm run calllink:preflight      # verificação completa, com evidência
```

### Pré-requisitos

Node ≥ 20 · conta Twilio com Flex · sender WhatsApp dedicado · chave da OpenAI ·
túnel HTTPS (o ConversationRelay exige `wss://`) · um celular com WhatsApp.

Sem dependências além de `express`, `twilio` e `ws` — sem framework de teste,
sem bundler no backend, sem banco. O runner é o `node:test`.

---

## Comandos

```bash
npm run dev                         # sobe o backend + WebSocket
npm run calllink:inventory          # snapshot do estado original
npm run calllink:provision          # cria/aponta os recursos (idempotente)
npm run calllink:preflight          # verificação completa, com evidência
npm run calllink:status             # verificação rápida
npm run calllink:reset              # limpa só o estado transitório
npm run calllink:restore -- --yes   # devolve a conta ao estado anterior
```

Testes, do mais barato ao mais caro:

```bash
npm test                            # structural — funções puras, sem rede
npm run calllink:smoke              # integration — recursos reais, nada cobrado
npm run calllink:smoke -- --live    # + envio real de WhatsApp
npm run calllink:e2e                # roteiro assistido (dry-run)
npm run calllink:e2e -- --live      # jornada real, ponta a ponta
```

Plugin do Flex (opcional — sem ele o contexto ainda chega nos atributos da task):

```bash
npm run plugin:build
npm run calllink:plugin-deploy
npm run calllink:plugin-rollback
```

Interfaces:

| Onde | O quê |
|---|---|
| `http://localhost:3000/calllink` | Control Center (operação) |
| `http://localhost:3000/calllink/chat?t=…` | Web Chat (cliente) |

---

## Arquitetura

```
server/
  index.js              boot, /health, endpoints internos, estáticos
  lib/
    config.js           CALLLINK_* com fallback; nunca escreve em process.env
    sessions.js         CalllinkSession — a identidade lógica da jornada
    events.js           timeline append-only, idempotente, projetável
    scenario.js         cenário ativo (trocável pelo Control Center)
    agent.js            IA + saudação (FONTE ÚNICA) + gatilho de humano
    whatsapp.js         inbound, convites, prontidão do canal
    webchat.js          Conversations real, proxied pelo servidor
    voice: twiml.js · relay.js · greeting-guard.js
    flex.js             Interactions API, atributos da task, watcher
    routing.js          fila e workflow dedicados (idempotente)
    routes.js           todas as rotas HTTP
    twilio.js · phone.js · tokens.js · wsauth.js · resources.js

public/
  index.html            Control Center
  chat.html             Web Chat do cliente

plugin-calllink-context/
  painel de contexto da jornada dentro do Flex (opcional)

scripts/
  calllink-inventory · provision · preflight · status · reset · restore
  calllink-smoke · e2e · plugin-deploy · plugin-rollback

tests/
  continuity · phone-identity · twiml · wbc · flex-context · isolation
```

### Decisões que valem explicar

**A sessão é a unidade, não a Conversation.** WhatsApp e Web vivem em
Conversations **diferentes** de propósito: misturar bindings de canais na mesma
conversa acopla o que não deve ser acoplado. O que viaja entre canais é a
`CalllinkSession`, e os canais são interações relacionadas a ela.

**O browser não fala com a Twilio.** O Web Chat é uma Conversation real, mas
quem publica e lê é o servidor; o cliente recebe por SSE. Isso elimina a
necessidade de emitir Access Token no frontend — nenhuma credencial sai do
servidor. O agente do Flex entra na mesma Conversation e a resposta dele chega
ao cliente por um webhook com escopo daquela conversa.

**Existe UMA fonte de saudação.** `agent.greeting()`, chamada pelo relay no
`setup` e pelo `openWebSession`. O TwiML **não** tem `welcomeGreeting` — ter os
dois faz a pessoa ouvir a mesma frase duas vezes, bug que já aconteceu em outra
demo desta conta. Há um guard por chamada (`greeting-guard.js`), um teste
estrutural e um check de preflight cuidando disso.

**A MESMA chamada vai para o Flex.** `<Connect action>` devolve o controle para
`/voice/calllink/handoff`, que responde `<Enqueue>`. Nenhuma chamada nova é
originada — e há teste garantindo que não existe `<Dial>` no caminho.

**Depois do handoff a IA cala em todos os canais.** Um único booleano na sessão
(`handedOff`), consultado por WhatsApp, Web e voz.

Em detalhe, com os fluxos desenhados: [docs/architecture.md](docs/architecture.md).
Rota a rota: [docs/api.md](docs/api.md).

---

## Sobre o WhatsApp Business Calling

`VOICE_CALL` e `VOICE_CALL_REQUEST` são **action types diferentes** e a demo não
os confunde ([docs](https://www.twilio.com/docs/content/twilio-call-to-action)):

| Action | Quem inicia a chamada | Papel aqui |
|---|---|---|
| `VOICE_CALL` | **o consumidor**, tocando no botão | **caminho principal do cenário 2** |
| `VOICE_CALL_REQUEST` | o negócio, depois da permissão | secundário / experimental |

`CALLLINK_WBC_MODE` escolhe o caminho:

- **`cta`** (padrão) — envia o Content Template com action `VOICE_CALL` e botão
  **"Ligar agora"**. O cliente toca, o WhatsApp abre a chamada, ela entra pelo
  `voice_application_sid` do sender e cai em `/voice/calllink/inbound`. É o que
  satisfaz P0.8/P0.9.
- **`permission`** — action `VOICE_CALL_REQUEST`. Secundário; não é o cenário 2.
- **`icon`** — mensagem livre apontando para o ícone de chamada do perfil.
  Caminho de **teste**: destrava um ensaio, mas **não** satisfaz o aceite.

O template do CTA é criado pelo `calllink:provision` com um único botão. Pela
regra do WhatsApp, um template de um botão só é enviável **em sessão** quando
não aprovado — e a jornada da Callink sempre começa com o cliente escrevendo
para nós, então a janela de 24h está aberta quando o CTA sai. Para usá-lo fora
da janela: `npm run calllink:provision -- --submit-approval`.

O que **não** é verificável por API: se a Meta habilitou o WhatsApp Calling no
número. O preflight não marca isso como READY — é exatamente o que a validação
live resolve.

## Estados de prontidão

O preflight não mistura "estruturalmente pronto" com "comprovado ao vivo":

| Estado | Significa |
|---|---|
| `NOT READY` | algo que **nós** podemos consertar (config, provision, backend fora do ar) |
| `BLOCKED` | dependência **externa** (aprovação Meta, capability da conta) |
| `STRUCTURAL READY` | tudo o que dá para provar sem telefone real |
| `LIVE UNVERIFIED` | o e2e ao vivo daquele cenário ainda não passou |
| `READY FOR LIVE TEST` | estrutural OK, faltando a jornada real |
| `READY FOR DEMO` | **só** depois do e2e live daquele cenário passar |

O e2e grava o resultado em `docs/live-validation.json`, com uma impressão
digital do ambiente. Se o sender, o TwiML App, o template do CTA ou a URL
pública mudarem, a validação vira `LIVE STALE` — validar um ambiente não prova
outro.

---

## Isolamento

Esta demo foi construída numa conta Twilio **compartilhada** com outras demos, e
isso moldou o desenho. Numa conta dedicada nada disso atrapalha; num ambiente
compartilhado, é o que impede uma demo de derrubar a outra.

Toda a superfície da Callink é namespaced, e o preflight mais
`tests/isolation.test.js` verificam cada linha:

| Recurso | Callink |
|---|---|
| Sender WhatsApp | dedicado, em `CALLLINK_WHATSAPP_FROM` |
| Webhook de mensagem | `/webhooks/calllink/whatsapp` |
| Rotas de voz | `/voice/calllink/*` |
| WebSocket | `/ws/calllink` |
| Fila / Workflow | `Callink · Atendimento (Demo)` — dedicados, criados por esta demo |
| Cenário (filtro) | `calllink-channel-orchestration` — filtro exclusivo no workflow |
| Variáveis | prefixo `CALLLINK_`, com fallback para a global, sem sobrescrever |

**A porta é o único recurso deliberadamente compartilhado**: o túnel HTTPS é
único e aponta para ela. Só uma demo pode estar no ar por vez — o preflight
falha explicitamente se o túnel estiver servindo outra.

`server/lib/config.js` também carrega guards que recusam assumir o sender ou o
WebSocket de demos vizinhas conhecidas. São específicos da conta de origem;
numa conta dedicada eles simplesmente nunca disparam.

### O que o provision altera fora desta pasta

Três coisas, todas com snapshot em `docs/calllink-original-state.json` e
desfeitas por `calllink:restore`:

1. **Conversations Address** do sender da Callink — criado
2. **TwiML App** `Callink WBC Voice (Demo)` — criado
3. **`voice_application_sid` do sender** — só o ponteiro; o app de terceiro que
   estava lá **não** é alterado

Nenhum `IncomingPhoneNumber`, Studio Flow, Messaging Service ou configuração do
Flex é tocado. O deploy do plugin, quando usado, **preserva** os plugins já
ativos no release do Flex e grava o release anterior como alvo do rollback.

---

## Segurança

| Item | Como |
|---|---|
| Assinatura Twilio | validada em todos os webhooks, contra `PUBLIC_BASE_URL + originalUrl` |
| Falha de assinatura na voz | responde TwiML falado, nunca silêncio |
| WebSocket | HMAC(authToken) na query, TTL 10 min, `timingSafeEqual` |
| Token de migração | HMAC-SHA256, expira em 30 min, nonce por sessão |
| PII em URL | nenhuma — o token carrega só `sessionId.nonce.expiresAt` |
| Telefone | completo só em memória; log, evento, UI e token usam a forma mascarada |
| Frontend | zero credencial; teste garante que nenhum SID/chave aparece em `public/` |
| Endpoints internos | só respondem em `localhost` |

O `.env` está no `.gitignore` e nunca deve ser commitado. Três arquivos gerados
descrevem a **sua** conta e também ficam fora do repo — `CALLLINK_RESOURCES.json`,
`docs/calllink-original-state.json` e `docs/live-validation.json`. A estrutura de
cada um está versionada no `.example` ao lado.

---

## Documentos

| Documento | Para quê |
|---|---|
| [docs/setup.md](docs/setup.md) | instalar do zero, numa conta nova |
| [RUNBOOK.md](RUNBOOK.md) | o que fazer no dia da apresentação |
| [docs/architecture.md](docs/architecture.md) | fluxos e decisões em detalhe |
| [docs/api.md](docs/api.md) | todas as rotas HTTP e o WebSocket |
| [.env.example](.env.example) | cada variável, o que faz, se é obrigatória |
| [CALLLINK_RESOURCES.example.json](CALLLINK_RESOURCES.example.json) | estrutura do razão de recursos criados/alterados |
| [docs/calllink-original-state.example.json](docs/calllink-original-state.example.json) | estrutura do snapshot usado pelo restore |

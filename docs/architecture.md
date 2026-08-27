# Callink · arquitetura

## O problema

Uma jornada de atendimento hoje quebra na fronteira dos canais. O cliente
escreve no WhatsApp, é levado para outro canal e recomeça do zero. Esta demo
existe para mostrar o contrário: a jornada é uma só, e o canal é uma escolha
dentro dela.

## A peça central: CalllinkSession

```
                     CalllinkSession
                   (identidade lógica)
                            │
        ┌───────────────────┼───────────────────┐
        │                   │                   │
   WhatsApp              Web Chat             Voice
 Conversation A       Conversation B         CallSid
        │                   │                   │
        └───────────────────┴───────────────────┘
                            │
                    Flex Interaction / Task
```

Cada canal é uma **interação relacionada**, não a mesma Conversation. Isso é
deliberado: participante de WhatsApp e participante de chat na mesma conversa
acoplariam canais que têm ciclos de vida diferentes. O que atravessa é o
contexto, e ele mora na sessão:

```json
{
  "sessionId": "cls_…",
  "customerPhone": "+55…",
  "customerName": "Maria",
  "intent": "billing_question",
  "summary": "Cliente iniciou atendimento no WhatsApp. Cobrança na fatura. …",
  "originChannel": "whatsapp",
  "currentChannel": "web",
  "channelPath": ["whatsapp", "web"],
  "handedOff": false
}
```

`channelPath` é o que vira `journey` no atributo da task e `WhatsApp → Web` na
tela do agente.

---

## Cenário 1 — WhatsApp → Web Chat → Flex

```
cliente ──WhatsApp──▶ Conversations Address (autocreation)
                              │ onMessageAdded
                              ▼
                   POST /webhooks/calllink/whatsapp
                              │
                     ingestCustomerMessage()
                     ├─ cria/recupera a sessão
                     ├─ classifica a intenção
                     └─ monta o resumo
                              │
                     convite com token assinado
                              │
cliente ──abre o link──▶ POST /api/calllink/web/session
                              │
                     ensureWebConversation()
                     ├─ Conversation REAL no Flex service
                     ├─ participante de chat (identity)
                     └─ webhook com escopo da conversa
                              │
                     greeting(session, 'web')   ← fonte única
                              │
cliente ──mensagem──▶ POST /api/calllink/web/message
                              │
                     wantsHuman() determinístico
                     ou OpenAI + tool handoff_to_human
                              │
                     Flex Interactions API
                     (media_channel_sid = a Conversation)
                              │
                     TaskRouter → Flex → agente
                              │
              agente responde na MESMA Conversation
                              │
                   webhook da conversa → SSE → browser
```

O browser nunca fala com a Twilio. Todo o tráfego passa pelo backend, o que
elimina a necessidade de um Access Token no frontend.

---

## Cenário 2 — WhatsApp → WhatsApp Business Calling → Flex

```
cliente ──WhatsApp──▶ webhook
                              │
              Content Template · action VOICE_CALL
                    botão "Ligar agora"
                              │
        o CONSUMIDOR toca no botão e inicia a chamada
                              │
        sender.voice_application_sid → TwiML App da Callink
                              │
                   POST /voice/calllink/inbound
                              │
                     findByPhone() recupera a jornada
                              │
              <Connect action="/voice/calllink/handoff">
                <ConversationRelay url="wss://…/ws/calllink?…">
                  <Parameter calllinkSessionId="cls_…">
                              │
                     WebSocket: setup
                              │
                     greeting(session, 'voice')   ← mesma fonte
                              │
                     prompt (last:true) → OpenAI → tokens de texto
                              │
                     "quero falar com alguém"
                              │
                     { type: 'end', handoffData }
                              │
                   POST /voice/calllink/handoff   ← MESMO CallSid
                              │
                <Enqueue workflowSid><Task attributes>
                              │
                     TaskRouter → Flex → agente WebRTC
```

Nenhuma chamada nova é originada. O `<Connect action>` é o que preserva a
ligação, e o `call_sid` no atributo da task é o mesmo da chamada original — é
assim que o Flex Voice casa task e mídia.

---

## Saudação: por que existe um único emissor

O `welcomeGreeting` do `<ConversationRelay>` **não é condicional** — o Relay
sempre o fala ao abrir a sessão. Se o backend também cumprimenta no `setup`, a
pessoa ouve a mesma frase duas vezes. Isso já aconteceu em outra demo desta
conta.

A regra aqui:

| Camada | Papel |
|---|---|
| `agent.greeting()` | única função que produz saudação, nos dois canais |
| `twiml.js` | **não** emite `welcomeGreeting` — e há comentário explicando |
| `greeting-guard.js` | guard por chamada; a 2ª tentativa é negada mas **registrada** |
| `tests/twiml.test.js` | falha se `welcomeGreeting` voltar ao TwiML |
| `calllink-preflight` | check estrutural sobre o TwiML gerado |
| `/api/calllink/diagnostics/:callSid` | responde "quantas saudações e de onde" |

O guard não compara texto de propósito: comparar strings mascararia uma segunda
fonte em vez de expô-la.

---

## Os dois action types do WhatsApp Business Calling

Confundi-los foi um erro real da primeira versão desta demo, e a correção está
espalhada por camadas de propósito:

| Camada | Onde a distinção vive |
|---|---|
| Config | `content.voiceCtaSid` vs `content.callPermissionSid` — variáveis separadas |
| Modo | `CALLLINK_WBC_MODE=cta` (principal) vs `permission` (secundário) vs `icon` (teste) |
| Envio | `sendVoiceInvitation()` tem três ramos, cada um com o seu action type |
| Eventos | `VOICE_CTA_SENT` vs `CALL_PERMISSION_REQUESTED` — nunca um evento genérico |
| Validação | `evaluateVoiceCta()` rejeita `VOICE_CALL_REQUEST` e templates mistos |
| Preflight | bloco `WBC Voice CTA Content` com SID, action, título e status |
| UI | "Voice Call CTA" vs "Call Permission Request" |
| Testes | `tests/wbc.test.js` |

Referência: [twilio/call-to-action](https://www.twilio.com/docs/content/twilio-call-to-action).

## Estados de prontidão

```
NOT READY ──── falha nossa (config, provision, backend)
BLOCKED ────── dependência externa (Meta, capability)
STRUCTURAL READY ─┬─ LIVE UNVERIFIED ──▶ READY FOR LIVE TEST
                  └─ LIVE VALIDATED ───▶ READY FOR DEMO
```

`docs/live-validation.json` guarda o resultado do e2e junto com uma impressão
digital do ambiente (sender, TwiML App, Content SID do CTA, URL pública, modo).
Mudou qualquer um → `LIVE STALE`, e o cenário volta a exigir validação.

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

---

## Observabilidade

`events.js` é append-only, com `once`/`dedupeKey` para idempotência e
`projectJourney()` puro. A UI **projeta** esses eventos — não guarda estado
próprio. Se um evento não aconteceu, nada na tela sugere que aconteceu.

`contextPreserved` só é verdadeiro quando um segundo canal abriu **e** havia
contexto capturado no WhatsApp. É um fato derivado, não um enfeite.

---

---

## O plugin do Flex

`plugin-calllink-context/` acrescenta ao Flex um painel com o contexto da
jornada: nome, canais percorridos, motivo e resumo. Duas superfícies, ligadas
por flags em `src/config.ts`:

| Flag | Onde aparece |
|---|---|
| `taskListPreview` | linha compacta no item da lista, **antes** de aceitar |
| `contextTab` | aba dentro do TaskCanvas nativo, **depois** de aceitar |

Três propriedades sustentam o desenho:

**Não faz nenhuma chamada de rede.** Tudo o que ele exibe já chega nos
atributos da task. Nada de token no frontend, nada de latência entre a task
tocar e o contexto aparecer.

**Só se ativa em tasks desta demo.** O marcador é `attributes.demo === 'calllink'`.
Task de qualquer outro fluxo passa reto, exatamente como antes — é o mesmo
princípio de isolamento do resto do projeto, aplicado à UI de um produto que é
compartilhado por todo mundo na conta.

**Não recebe segredo.** `src/config.ts` vai para um bundle público e carrega só
rótulos, cores e mapeamentos. O telefone chega já mascarado; `tests/flex-context.test.js`
falha se um número completo ou um nome de cliente aparecer no que vai à tela.

O painel degrada por partes: `journeyLabel` já vem pronto nos atributos, e o
mapa `JOURNEY_LABELS` é o fallback. É o que faz o cenário 2 funcionar sem
mudança de código — a jornada `whatsapp_voice_flex` já tem rótulo.

### Deploy numa conta com outros plugins

No Flex, uma Configuration é a lista **completa** de plugins habilitados:
publicar sem cuidado desabilita os que não foram incluídos. `calllink-plugin-deploy`
monta a nova Configuration **preservando** os plugins já ativos no release
corrente, e grava o release anterior em `CALLLINK_RESOURCES.json` como alvo de
`calllink-plugin-rollback`.

---

## Limites conhecidos

| Limite | Natureza |
|---|---|
| Habilitação do WhatsApp Calling no lado Meta não é verificável por API | dependência externa — resolvida pela validação live, nunca marcada como READY |
| `VOICE_CALL` / `VOICE_CALL_REQUEST` estão em private beta em regiões selecionadas | dependência externa da conta |
| Template do CTA não aprovado só é enviável em sessão de 24h | aceitável: a jornada sempre começa com o cliente escrevendo |
| Sessões vivem em memória | escolha: a jornada dura a demonstração; a timeline é que persiste |
| Porta 3000 compartilhada | o túnel ngrok é único; só uma demo no ar por vez |
| O plugin do Flex é opcional | sem ele o contexto continua chegando nos atributos da task e em `/api/calllink/flex-context/:sessionId`, só que na visualização crua |

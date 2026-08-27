# Callink · setup do zero

Como colocar a demo de pé numa máquina e numa conta Twilio que nunca a viram.

Se você só quer operar uma instalação que já existe, o documento é outro:
[RUNBOOK.md](../RUNBOOK.md).

Tempo realista: **40–60 min** para o cenário 1 (WhatsApp → Web → Flex). O
cenário 2 (voz por WhatsApp Business Calling) depende de habilitações do lado da
Meta que **não** são resolvidas por código — leia [Cenário 2](#7-cenário-2-whatsapp-business-calling)
antes de prometer uma data.

---

## 1. Pré-requisitos

| O quê | Por quê | Como conferir |
|---|---|---|
| **Node.js ≥ 20** | usa `--env-file`, `node:test` e `fetch` nativos | `node -v` |
| **Conta Twilio** com **Flex** provisionado | a jornada termina em atendimento humano | Console → Flex |
| **Sender WhatsApp dedicado** | o provision reaponta o inbound dele | Messaging → Senders → WhatsApp |
| **Chave da OpenAI** | o agente de IA | `platform.openai.com` |
| **Túnel HTTPS** para a sua porta | a Twilio precisa alcançar os webhooks | `ngrok http 3000` |
| **Um celular** com WhatsApp | é o cliente da demo | — |

Três armadilhas que valem ser ditas antes de você começar:

**O túnel precisa ser HTTPS.** O ConversationRelay abre um WebSocket e só aceita
`wss://`. Sem HTTPS não existe cenário 2 — e o preflight falha explicando isso.

**A URL do túnel precisa ser estável durante a demo.** O ngrok gratuito troca o
subdomínio a cada reinício, e trocar a URL significa refazer o provision e
revalidar (o e2e marca `LIVE STALE`). Um domínio reservado economiza retrabalho.

**O sender WhatsApp precisa ser dedicado.** O provision aponta o Conversations
Address dele para o webhook desta demo. Se aquele número já atende um Studio
Flow ou outra aplicação, aquele fluxo para de receber mensagens enquanto a
Callink estiver provisionada.

---

## 2. Instalação

```bash
git clone <url-do-repo> calllink
cd calllink
npm install
cp .env.example .env
```

O [`.env.example`](../.env.example) é o mapa: cada variável tem o que é, se é
obrigatória e o que acontece quando fica vazia. Vale ler antes de preencher.

---

## 3. Preencher o `.env` — o mínimo para o cenário 1

Nesta primeira passada, seis variáveis. As demais o provision entrega prontas.

```bash
CALLLINK_PUBLIC_BASE_URL=https://<seu-tunel>            # sem barra no final
TWILIO_ACCOUNT_SID=AC…
TWILIO_AUTH_TOKEN=…
CALLLINK_WHATSAPP_FROM=whatsapp:+55…                    # o sender dedicado
TWILIO_CONVERSATIONS_SERVICE_SID=IS…                    # o service do Flex
TWILIO_FLEX_WORKSPACE_SID=WS…
OPENAI_API_KEY=sk-…
CALLLINK_DEMO_CUSTOMER_NUMBER=+55…                      # o celular que vai atuar de cliente
CALLLINK_DEMO_CUSTOMER_NAME=<nome que aparece na tela>
```

Onde achar cada SID no Console:

| Variável | Console |
|---|---|
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | página inicial, *Account Info* |
| `TWILIO_CONVERSATIONS_SERVICE_SID` | Conversations → Services. Com Flex, use o service do Flex — é nele que o agente enxerga a conversa |
| `TWILIO_FLEX_WORKSPACE_SID` | TaskRouter → Workspaces (com Flex, costuma se chamar *Flex Task Assignment*) |
| `CALLLINK_WHATSAPP_SENDER_SID` | Messaging → Senders → WhatsApp (`XE…`). Opcional, mas sem ele o preflight não confere o roteamento de voz do sender |

Uma nota sobre o prefixo: toda variável `CALLLINK_*` cai na global equivalente
quando vazia (`CALLLINK_TWILIO_ACCOUNT_SID` → `TWILIO_ACCOUNT_SID`). Isso existe
porque a demo nasceu numa conta compartilhada com outras. Numa conta só sua,
preencha as globais e ignore os pares `CALLLINK_*` — a única exceção é
`CALLLINK_WHATSAPP_FROM`, que **não** tem global.

---

## 4. Subir o túnel

```bash
ngrok http 3000
```

Copie a URL `https://` para `CALLLINK_PUBLIC_BASE_URL`. Toda vez que essa URL
mudar, você precisa refazer o passo 5 — os webhooks registrados na Twilio
apontam para ela.

---

## 5. Provisionar

**A ordem importa.** O inventory tira o retrato da conta *antes* de qualquer
alteração, e o provision se recusa a rodar sem ele — sem snapshot não existe
caminho de volta.

```bash
npm run calllink:inventory
```

Escreve `docs/calllink-original-state.json`: o sender como estava, para onde o
`voice_application_sid` dele apontava, e os recursos vizinhos que a demo não
pode tocar. Estrutura documentada em
[`calllink-original-state.example.json`](calllink-original-state.example.json).

```bash
npm run calllink:provision
```

Idempotente — pode rodar quantas vezes quiser. Ele cria:

1. **Fila e workflow** dedicados no TaskRouter, com filtro pelo cenário `calllink-channel-orchestration`
2. **Conversations Address** para o sender, apontando o inbound do WhatsApp para `/webhooks/calllink/whatsapp`
3. **TwiML App** `Callink WBC Voice (Demo)` → `/voice/calllink/inbound`
4. **Content Template** com action `VOICE_CALL` e botão "Ligar agora"
5. **Reaponta o `voice_application_sid` do sender** para o TwiML App acima

O item 5 é o único campo que a demo altera em recurso pré-existente. O app que
estava lá **não** é modificado — só o ponteiro. Tudo é registrado em
`CALLLINK_RESOURCES.json` e desfeito por `calllink:restore`.

No fim, o provision imprime quatro SIDs. **Cole no `.env`:**

```bash
CALLLINK_VOICE_CTA_CONTENT_SID=HX…
CALLLINK_TWIML_APP_SID=AP…
CALLLINK_FLEX_WORKFLOW_SID=WW…
CALLLINK_FLEX_QUEUE_SID=WQ…
```

Fixar esses valores faz as execuções seguintes serem estáveis em vez de
redescobrirem os recursos pelo nome.

---

## 6. Verificar

```bash
npm test                    # funções puras, sem rede — deve dar tudo verde
npm run dev                 # em outro terminal
npm run calllink:preflight
```

O preflight é a autoridade sobre "está pronto?". Ele nunca marca ✔ por
inferência, e não mistura *estruturalmente pronto* com *comprovado ao vivo*:

| Estado | Significa | Ação |
|---|---|---|
| `NOT READY` | algo que **você** conserta | a mensagem diz o quê |
| `BLOCKED` | dependência **externa** (Meta, capability da conta) | ver seção 7 |
| `STRUCTURAL READY` | tudo o que dá para provar sem telefone real | siga para o e2e |
| `READY FOR LIVE TEST` | falta a jornada real | `npm run calllink:e2e -- --live` |
| `READY FOR DEMO` | o e2e live daquele cenário passou | pode apresentar |

Falhas comuns nesta etapa:

| Mensagem | Causa | Correção |
|---|---|---|
| `PUBLIC_BASE_URL não é https` | túnel em http | o ConversationRelay exige `wss://` |
| `Inbound webhook — sem Conversations Address` | provision não rodou | `npm run calllink:provision` |
| `Túnel público está servindo "<outra coisa>"` | outro processo na porta | derrube o outro |
| `Agente Available — nenhum disponível` | Flex fechado | abra o Flex e fique **Available** |
| `TTS provider "X" não é suportado` | valor fora da lista | Google, Amazon, ElevenLabs, Deepgram, Inworld, Rime |

Então rode a jornada real uma vez:

```bash
npm run calllink:e2e -- --live
```

O resultado é gravado em `docs/live-validation.json` junto com uma impressão
digital do ambiente (sender, TwiML App, Content SID, URL pública, modo). Se
qualquer um desses mudar, a validação vira `LIVE STALE` — validar um ambiente
não prova outro.

A partir daqui o [RUNBOOK](../RUNBOOK.md) assume.

---

## 7. Cenário 2 · WhatsApp Business Calling

**Leia antes de prometer prazo.** O cenário 1 depende só de você. O cenário 2
depende de terceiros.

`VOICE_CALL` e `VOICE_CALL_REQUEST` são action types **diferentes**, e a demo
não os confunde ([docs](https://www.twilio.com/docs/content/twilio-call-to-action)):

| Action | Quem inicia a chamada | Papel |
|---|---|---|
| `VOICE_CALL` | **o consumidor**, tocando no botão | caminho principal |
| `VOICE_CALL_REQUEST` | o negócio, depois da permissão | secundário |

`CALLLINK_WBC_MODE` escolhe o caminho: `cta` (padrão, o principal), `permission`
(secundário) ou `icon` (caminho de teste, que destrava um ensaio mas **não**
satisfaz o aceite da demo).

O que **não** é verificável por API — e por isso o preflight marca `BLOCKED` em
vez de fingir que está pronto:

- **O WhatsApp Calling precisa estar habilitado no número pelo lado da Meta.**
  Nenhuma chamada de API responde isso. Só a validação live prova.
- **`VOICE_CALL` / `VOICE_CALL_REQUEST` estão em beta restrito**, por região e
  por conta. Se a sua conta não tem a capability, o template não é criado.

Se o cenário 2 estiver bloqueado, o cenário 1 funciona sozinho e já prova a
tese — a continuidade de contexto entre canais é a mesma.

---

## 8. Plugin do Flex (opcional)

O plugin `plugin-calllink-context` mostra ao agente, dentro do Flex, o contexto
da jornada: nome, canais percorridos, motivo e resumo. É opcional — sem ele o
contexto continua chegando nos atributos da task, só que na visualização crua.

```bash
npm --prefix plugin-calllink-context install
npm run plugin:build
npm run calllink:plugin-deploy
npm run calllink:plugin-rollback   # volta ao release anterior
```

**Se a sua conta Flex já tem outros plugins ativos, leia isto.** No Flex, uma
Configuration é a lista completa de plugins habilitados — publicar sem cuidado
*desabilita* os que não foram incluídos. O `plugin-deploy` preserva os plugins
já ativos de propósito, e grava o release anterior em `CALLLINK_RESOURCES.json`
como alvo do rollback. Confira o release ativo antes e depois na primeira vez.

O plugin não faz nenhuma chamada de rede: tudo o que ele exibe já vem nos
atributos da task. Ele só se ativa em tasks com `attributes.demo === 'calllink'`
— tasks de qualquer outro fluxo seguem exatamente como antes.

---

## 9. Desfazer

```bash
npm run calllink:reset              # só o transitório: sessões, timeline, conversas, tasks
npm run calllink:restore            # dry-run: mostra o plano, não aplica
npm run calllink:restore -- --yes   # aplica
```

O restore devolve o `voice_application_sid` do sender ao valor original e remove
o Address e o TwiML App que a demo criou. A fila e o workflow ficam — são
dedicados e não atrapalham nada.

---

## 10. Se você for tornar este repositório público

O `.gitignore` já mantém fora do repo o `.env` e os três arquivos que descrevem
a sua conta (`CALLLINK_RESOURCES.json`, `docs/calllink-original-state.json`,
`docs/live-validation.json`). Antes de publicar, ainda vale conferir:

```bash
git ls-files | xargs grep -lE 'AC[0-9a-f]{32}|sk-[A-Za-z0-9_-]{20,}'
```

E um detalhe do histórico: `server/lib/config.js` carrega, hardcoded, os
identificadores das demais demos que dividem a conta de origem — é um guard
real, que impede a Callink de assumir um sender alheio. Numa conta dedicada
esse bloco não tem função; se ele te incomodar num repo público, o caminho é
movê-lo para variável de ambiente (o guard, os testes de `tests/isolation.test.js`
e três scripts leem `FOREIGN`).

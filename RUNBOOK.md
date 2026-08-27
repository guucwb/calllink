# Callink · runbook da apresentação

## 15 minutos antes

**Terminal 1**

```bash
cd <pasta-do-projeto>
npm run dev
```

**Terminal 2**

```bash
npm run calllink:preflight
```

Espere ler:

```
Scenario 1  WhatsApp → Web → Flex
            STRUCTURAL READY
            LIVE VALIDATED 2026-08-13T…
            READY FOR DEMO
```

Se ainda aparecer `LIVE UNVERIFIED` / `READY FOR LIVE TEST`, a jornada real
daquele cenário nunca foi comprovada neste ambiente. Rode uma vez:

```bash
npm run calllink:e2e -- --live
```

Se não estiver READY, a mensagem diz exatamente o que fazer. Os casos comuns:

| Sintoma | Causa | O que fazer |
|---|---|---|
| `Túnel público ... está servindo "<outra coisa>"` | outro processo ocupa a porta | derrube o outro e suba a Callink |
| `Inbound webhook — sem Conversations Address` | ainda não provisionou | `npm run calllink:provision` |
| `Agente Available — nenhum disponível` | Flex fechado | abra o Flex e fique **Available** |
| `Voice routing do sender — aponta para AP…` | algo repontou o sender | `npm run calllink:provision` |
| `BLOCKED · WBC Voice CTA` | template do CTA ausente ou com action errada | `npm run calllink:provision` |
| `LIVE STALE · mudou: …` | o ambiente mudou desde a última validação | revalide: `npm run calllink:e2e -- --live` |

Abra o Control Center: **http://localhost:3000/calllink**

Deixe o Flex aberto, com o agente **Available**.

---

## Cenário 1 — WhatsApp → Web → Flex

No Control Center, selecione **WhatsApp → Web → Flex** e clique em **Reset demo**.

1. Do celular da demo, mande no WhatsApp para o sender da demo — é o
   `CALLLINK_WHATSAPP_FROM` do `.env`, e o preflight o imprime no cabeçalho:

   > Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.

2. Chega a confirmação e o convite com o link do atendimento digital.
3. Toque no link. O chat abre dizendo:

   > Vi que você estava falando conosco pelo WhatsApp sobre uma cobrança na sua
   > fatura. Podemos continuar daqui. Como posso ajudar?

   **É aqui que a tese fica em pé.** Vale mostrar a faixa "Contexto do
   atendimento" com a jornada `WhatsApp → Web`.

4. Converse uma ou duas vezes.
5. Escreva **"quero falar com alguém"**.
6. No Flex, a task chega com nome, jornada, motivo e resumo. Aceite.
7. Responda pelo Flex — a mensagem aparece no chat do cliente.
8. Escreva mais alguma coisa como cliente: **a IA não responde mais**.

No Control Center, a timeline mostra a jornada inteira, com horário.

---

## Cenário 2 — WhatsApp → Voice → Flex

No Control Center, selecione **WhatsApp → Voice → Flex** e **Reset demo**.

1. Mande o mesmo relato pelo WhatsApp.
2. Chega o CTA com o botão **Ligar agora** (action `VOICE_CALL`).
3. Toque em **Ligar agora** — é o cliente quem inicia a chamada.
4. A IA atende já sabendo do contexto:

   > Oi, <nome>. Vi que você estava falando com a gente pelo WhatsApp sobre uma
   > cobrança na sua fatura. Podemos continuar por aqui. Como posso ajudar?

   O nome vem de `CALLLINK_DEMO_CUSTOMER_NAME`.

5. Converse. Pode interromper a IA no meio da fala — é suportado.
6. Diga **"quero falar com alguém"**.
7. A **mesma** ligação vai para o Flex. Aceite e fale com o cliente.

Se quiser mostrar que não houve chamada nova: o `call_sid` no atributo da task é
o mesmo da chamada original.

---

## Entre os cenários

Nada de editar `.env` nem código. Só:

1. Control Center → selecionar o outro cenário
2. **Reset demo**

---

## Se algo der errado no palco

| Situação | O que acontece | O que fazer |
|---|---|---|
| A IA fica muda no chat | fallback determinístico assume | continue; a jornada não quebra |
| OpenAI fora do ar | o agente determinístico responde e transfere | siga para o handoff |
| A chamada cai no "não consegui transferir" | o handoff não achou a jornada | encerre e refaça — o reset limpa |
| A task não aparece | agente não está Available | fique Available; a task está na fila |
| O link do chat expirou | token com 30 min de validade | mande a mensagem de novo no WhatsApp |

Nenhuma falha termina em silêncio na ligação: sempre há uma fala antes do
encerramento.

---

## Depois da apresentação

```bash
npm run calllink:reset            # limpa sessões, timeline, tasks e conversas da demo
npm run calllink:restore -- --yes # devolve sender, address e TwiML app ao estado original
```

O `restore` roda em dry-run sem `--yes` e mostra o plano antes de aplicar.

O que o reset **não** apaga, de propósito: o snapshot em `docs/`, o
`CALLLINK_RESOURCES.json`, a fila e o workflow (dedicados) e qualquer recurso de
outra demo.

---

## Se esta é a primeira vez nesta máquina

Este runbook pressupõe uma instalação já provisionada e validada ao vivo. Se o
preflight reclamar de configuração, ou se você acabou de clonar o repositório, o
documento é outro: [docs/setup.md](docs/setup.md).

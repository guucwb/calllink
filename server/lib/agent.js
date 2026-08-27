/**
 * Agente da Callink — um só, para os dois canais.
 *
 * Existe UM agente e UMA fonte de saudação porque Web e voz precisam ter
 * exatamente o mesmo entendimento da jornada. Se cada canal tivesse o seu, eles
 * divergiriam sobre o que "sabem" do cliente — e é justamente a continuidade
 * que esta demo prova.
 *
 * Classificação: a LÓGICA e o MODELO são EXTERNOS (OpenAI). O transporte, o STT
 * e o TTS são Twilio ConversationRelay. Não usamos ElevenLabs Agent.
 *
 * Regra dura: nem a chamada nem o chat podem cair por causa da IA. Qualquer
 * falha do modelo (indisponível, timeout, JSON inválido, resposta vazia) cai no
 * agente determinístico, que sozinho já cumpre a narrativa.
 */

import { config } from './config.js';
import { aiContext } from './sessions.js';

/* ------------------------------------------------------------------ */
/* Detecção determinística                                             */
/* ------------------------------------------------------------------ */

/**
 * Pedido explícito de atendimento humano.
 *
 * A lista cobre as formas pedidas no roteiro e as variações naturais. É
 * determinística de propósito: este é o gatilho mais importante da demo e não
 * pode depender do humor do modelo.
 */
const HUMANO = '(algu[ée]m|pessoa|atendente|humano|especialista|consultor)';
const ARTIGO = '(um|uma|o|a)\\s+';

const WANTS_HUMAN = new RegExp(
  [
    `falar\\s+com\\s+(${ARTIGO})?${HUMANO}`, // "falar com alguém", "falar com um humano"
    `quero\\s+(${ARTIGO})?${HUMANO}`, // "quero um atendente"
    `prefiro\\s+(${ARTIGO})?${HUMANO}`, // "prefiro uma pessoa"
    'me\\s+transfer', // "me transfere"
    'transfer[ie]r?\\s*(me)?', // "transferir", "transfere"
    'atendimento\\s+humano',
    'pessoa\\s+de\\s+verdade',
    `n[ãa]o\\s+quero\\s+(falar\\s+com\\s+)?(${ARTIGO})?(rob[ôo]|bot|m[áa]quina|ia)`,
  ].join('|'),
  'i'
);

export function wantsHuman(text) {
  return WANTS_HUMAN.test(String(text || ''));
}

/** Intenções que a demo reconhece. Nenhum sistema real de billing é envolvido. */
const INTENTS = [
  { key: 'billing_question', label: 'Cobrança na fatura', re: /(cobran[çc]a|fatura|boleto|valor|cobrad[oa]|conta|d[ée]bito|estorno|pagamento)/i },
  { key: 'technical_support', label: 'Suporte técnico', re: /(n[ãa]o\s+funciona|sem\s+sinal|lento|problema\s+t[ée]cnico|internet|conex[ãa]o|instabilidade)/i },
  { key: 'plan_change', label: 'Mudança de plano', re: /(mudar\s+de\s+plano|trocar\s+de\s+plano|upgrade|downgrade|outro\s+plano)/i },
  { key: 'cancellation', label: 'Cancelamento', re: /(cancelar|cancelamento|encerrar\s+(o\s+)?contrato)/i },
];

/**
 * Classificação determinística da intenção.
 * @returns {{intent:string, label:string, source:'classificador'}|null}
 */
export function classifyIntent(text) {
  const t = String(text || '');
  for (const i of INTENTS) {
    if (i.re.test(t)) return { intent: i.key, label: i.label, source: 'classificador' };
  }
  return null;
}

export const intentLabel = (key) => INTENTS.find((i) => i.key === key)?.label || key || 'Atendimento';

/**
 * Resumo da jornada, em uma frase por etapa.
 *
 * É este texto que o agente do Flex lê. Ele descreve apenas o que realmente
 * aconteceu — canal de origem, motivo, migração e pedido de humano.
 */
export function buildSummary(session) {
  const linhas = [];
  const origem = { whatsapp: 'no WhatsApp', web: 'no chat do site', whatsapp_voice: 'por voz no WhatsApp' };

  linhas.push(`Cliente iniciou atendimento ${origem[session.originChannel] || 'no WhatsApp'}.`);
  if (session.intent) linhas.push(`${intentLabel(session.intent)}.`);

  const primeira = session.transcript.find((t) => t.channel === 'whatsapp' && t.role === 'customer');
  if (primeira) linhas.push(`Relato: "${String(primeira.text).slice(0, 140)}".`);

  if (session.currentChannel !== session.originChannel) {
    const destino = { web: 'Web Chat', whatsapp_voice: 'voz pelo WhatsApp', voice: 'voz' };
    linhas.push(`Migrou para ${destino[session.currentChannel] || session.currentChannel}.`);
  }
  if (session.handedOff) linhas.push('Solicitou atendimento humano.');

  return linhas.join(' ');
}

/* ------------------------------------------------------------------ */
/* Saudação — FONTE ÚNICA                                              */
/* ------------------------------------------------------------------ */

/**
 * Saudação contextual da jornada.
 *
 * Esta é a ÚNICA função que produz saudação, nos dois canais. Não existe
 * `welcomeGreeting` no TwiML (ver twiml.js) e o Web Chat não escreve saudação
 * no frontend — os dois chamam daqui. Uma segunda fonte significaria a pessoa
 * ouvindo/lendo a mesma frase duas vezes, que é o bug que já aconteceu em
 * outra demo.
 *
 * @param {object} session
 * @param {'web'|'voice'} channel
 */
export function greeting(session, channel) {
  const nome = session.customerName ? `, ${session.customerName}` : '';
  const assunto = session.intent ? assuntoEmPortugues(session.intent) : 'o seu atendimento';
  const veioDoWhatsApp = session.originChannel === 'whatsapp';

  if (channel === 'voice') {
    if (!veioDoWhatsApp) {
      return `Oi${nome}. Aqui é o atendimento digital da Callink. Como posso ajudar?`;
    }
    return (
      `Oi${nome}. Vi que você estava falando com a gente pelo WhatsApp sobre ${assunto}. ` +
      'Podemos continuar por aqui. Como posso ajudar?'
    );
  }

  if (!veioDoWhatsApp) {
    return `Olá${nome}. Aqui é o atendimento digital da Callink. Como posso ajudar?`;
  }
  return (
    `Vi que você estava falando conosco pelo WhatsApp sobre ${assunto}. ` +
    'Podemos continuar daqui. Como posso ajudar?'
  );
}

function assuntoEmPortugues(intent) {
  return (
    {
      billing_question: 'uma cobrança na sua fatura',
      technical_support: 'um problema técnico',
      plan_change: 'uma mudança de plano',
      cancellation: 'um cancelamento',
    }[intent] || 'o seu atendimento'
  );
}

/** Frase de confirmação antes do handoff. Curta, e a mesma nos dois canais. */
export function handoffAcknowledgement(channel) {
  return channel === 'voice'
    ? 'Claro. Vou transferir você para um especialista e passar o contexto do atendimento.'
    : 'Claro. Vou chamar um especialista e passar para ele o contexto do nosso atendimento.';
}

/* ------------------------------------------------------------------ */
/* Agente determinístico (fallback e caminho base)                     */
/* ------------------------------------------------------------------ */

/**
 * Resposta sem modelo. Cumpre a narrativa sozinha: reconhece o assunto trazido
 * do WhatsApp, responde curto e transfere quando pedem humano.
 */
export function deterministicRespond({ session, utterance, channel }) {
  if (wantsHuman(utterance)) {
    return {
      text: handoffAcknowledgement(channel),
      handoff: { reason: 'customer_requested_human' },
      source: 'fallback',
    };
  }

  const assunto = assuntoEmPortugues(session.intent);
  const turnos = session.transcript.filter((t) => t.channel === channelKey(channel) && t.role === 'customer').length;

  if (turnos <= 1) {
    return {
      text:
        `Entendi. Sobre ${assunto}: consigo verificar isso com você por aqui. ` +
        'Pode me dizer o que apareceu de diferente na sua fatura?',
      handoff: null,
      source: 'fallback',
    };
  }

  return {
    text:
      'Obrigado pelos detalhes. Já registrei tudo no seu atendimento. ' +
      'Quer que eu chame um especialista para resolver isso com você agora?',
    handoff: null,
    source: 'fallback',
  };
}

const channelKey = (channel) => (channel === 'voice' ? 'whatsapp_voice' : 'web');

/* ------------------------------------------------------------------ */
/* OpenAI                                                              */
/* ------------------------------------------------------------------ */

function systemPrompt(channel) {
  const base = `Você é o assistente digital da Callink, uma empresa de serviços que atende clientes por WhatsApp, chat no site e voz.

Regras de conteúdo:
- Português do Brasil, natural e cordial.
- MUITO conciso: no máximo 2 frases curtas.
- UMA pergunta por vez, no máximo.
- Sem menus numéricos, sem listas, sem emojis, sem markdown.
- NUNCA invente valores, datas, protocolos ou detalhes de fatura. Você não tem acesso a um sistema de cobrança.
- Nunca prometa estorno, desconto ou prazo.
- Você JÁ conhece o assunto que o cliente trouxe do WhatsApp. Não peça para ele repetir o problema.
- Nunca fale sobre preço de canais, custo ou economia.

Sobre transferência:
- Se o cliente pedir uma pessoa/atendente/especialista, confirme em uma frase e chame a ferramenta handoff_to_human imediatamente.
- Você também pode oferecer o especialista quando não conseguir resolver, mas nunca insista.`;

  if (channel === 'voice') {
    return `${base}

Você está em uma LIGAÇÃO TELEFÔNICA e seu texto será falado por TTS. Escreva como se falasse: sem siglas soletradas, sem pontuação decorativa, sem ler links.`;
  }

  return `${base}

Você está em um CHAT no site. Respostas curtas, em texto simples.`;
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'handoff_to_human',
      description:
        'Transfere o atendimento para um especialista humano no Flex, levando todo o contexto da jornada. ' +
        'Use imediatamente quando o cliente pedir uma pessoa.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            enum: ['customer_requested_human', 'cannot_resolve', 'sensitive_case'],
          },
          summary: { type: 'string', description: 'Resumo em 1-2 frases do que o cliente precisa.' },
        },
        required: ['reason'],
      },
    },
  },
];

function buildMessages(session, channel) {
  const ctx = aiContext(session);
  const msgs = [
    { role: 'system', content: systemPrompt(channel) },
    {
      role: 'system',
      content:
        `CONTEXTO DA JORNADA (já conhecido, não peça de novo):\n` +
        `- Cliente: ${ctx.customerName || 'não identificado'}\n` +
        `- Canal de origem: ${ctx.originChannel}\n` +
        `- Canal atual: ${ctx.currentChannel}\n` +
        `- Jornada: ${ctx.journey}\n` +
        `- Motivo: ${ctx.intent ? intentLabel(ctx.intent) : 'ainda não classificado'}\n` +
        `- Resumo: ${ctx.summary || '—'}\n` +
        (ctx.whatsappMessages.length
          ? `- O que o cliente disse no WhatsApp:\n  ${ctx.whatsappMessages.join('\n  ')}`
          : ''),
    },
  ];

  // Só o histórico do canal ATUAL vira turno de conversa; o do WhatsApp já foi
  // entregue acima como contexto, e duplicá-lo confundiria o modelo.
  const atual = channelKey(channel);
  for (const t of session.transcript.filter((x) => x.channel === atual).slice(-12)) {
    msgs.push({ role: t.role === 'customer' ? 'user' : 'assistant', content: String(t.text) });
  }

  return msgs;
}

async function callOpenAI(messages, { signal }) {
  const body = {
    model: config.ai.model,
    messages,
    tools: TOOLS,
    max_completion_tokens: config.ai.maxOutputTokens,
  };
  if (config.ai.reasoningEffort) body.reasoning_effort = config.ai.reasoningEffort;

  const post = (payload) =>
    fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.ai.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

  let res = await post(body);

  // Único retry seguro: alguns modelos rejeitam `reasoning_effort`, outros o
  // exigem junto de tools. Tentamos o sentido oposto uma vez.
  if (res.status === 400) {
    const alt = { ...body };
    if (alt.reasoning_effort) delete alt.reasoning_effort;
    else alt.reasoning_effort = 'none';
    res = await post(alt);
  }

  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OpenAI HTTP ${res.status}: ${t.slice(0, 120)}`);
  }
  return res.json();
}

/**
 * Resposta do agente. NUNCA lança.
 *
 * @param {{session:object, utterance:string, channel:'web'|'voice'}} args
 * @returns {Promise<{text:string, handoff:{reason:string,summary?:string}|null,
 *                    source:'openai'|'fallback', fallbackReason?:string}>}
 */
export async function respond({ session, utterance, channel = 'web' }) {
  /* O pedido de humano é determinístico e vem ANTES do modelo. É o gatilho mais
   * importante da demo — não pode depender de o modelo decidir chamar a tool. */
  if (wantsHuman(utterance)) {
    return {
      text: handoffAcknowledgement(channel),
      handoff: { reason: 'customer_requested_human' },
      source: 'deterministic-handoff',
    };
  }

  if (config.ai.provider !== 'openai' || !config.ai.apiKey) {
    return { ...deterministicRespond({ session, utterance, channel }), fallbackReason: 'IA não configurada' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);

  try {
    const messages = buildMessages(session, channel);
    let json = await callOpenAI(messages, { signal: controller.signal });
    let choice = json?.choices?.[0]?.message;

    // No máximo 2 rodadas de tools — o tempo da ligação não permite mais.
    for (let round = 0; round < 2; round++) {
      const calls = choice?.tool_calls || [];
      if (!calls.length) break;

      messages.push(choice);

      for (const call of calls) {
        if (call.function?.name === 'handoff_to_human') {
          let args = {};
          try {
            args = JSON.parse(call.function?.arguments || '{}');
          } catch {
            args = {};
          }
          clearTimeout(timer);
          return {
            text: (choice.content || '').trim() || handoffAcknowledgement(channel),
            handoff: { reason: args.reason || 'cannot_resolve', summary: args.summary || null },
            source: 'openai',
          };
        }

        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({ error: `ferramenta desconhecida: ${call.function?.name}` }),
        });
      }

      json = await callOpenAI(messages, { signal: controller.signal });
      choice = json?.choices?.[0]?.message;
    }

    const text = (choice?.content || '').trim();
    if (!text) {
      return { ...deterministicRespond({ session, utterance, channel }), fallbackReason: 'modelo retornou vazio' };
    }
    return { text, handoff: null, source: 'openai' };
  } catch (err) {
    const reason =
      err.name === 'AbortError' ? `timeout ${config.ai.timeoutMs}ms` : String(err.message).slice(0, 120);
    return { ...deterministicRespond({ session, utterance, channel }), fallbackReason: reason };
  } finally {
    clearTimeout(timer);
  }
}

export { INTENTS };

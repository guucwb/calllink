/**
 * WhatsApp inbound — o começo das duas jornadas.
 *
 * Caminho real, sem simulação:
 *   1. O cliente envia WhatsApp para CALLLINK_WHATSAPP_FROM.
 *   2. O Conversations Address desse sender (criado pelo calllink:provision)
 *      tem autocreation em webhook, apontando para /webhooks/calllink/whatsapp
 *      com filtro onMessageAdded.
 *   3. A Twilio cria a Conversation e adiciona o cliente como participante REAL
 *      (messaging_binding address + proxyAddress). Não é Chat SDK.
 *   4. Este módulo recebe o evento, cria/recupera a CalllinkSession, classifica
 *      a intenção e responde na MESMA Conversation — o que entrega de volta no
 *      WhatsApp do cliente.
 *   5. Conforme o cenário ativo, envia o convite para Web Chat ou para voz.
 *
 * O estado do bot vive na CalllinkSession (memória) e o marcador da demo nos
 * attributes da Conversation (durável, é o que o reset usa para saber o que é
 * nosso nesta conta compartilhada).
 */

import { config, urls } from './config.js';
import { conversationsService, twilioFetch, contentApi } from './twilio.js';
import { normalizeWhatsApp, maskPhone, participantBinding, samePhone } from './phone.js';
import { record } from './events.js';
import { activeScenario } from './scenario.js';
import { classifyIntent, intentLabel, buildSummary } from './agent.js';
import { issueHandoffToken } from './tokens.js';
import {
  getOrCreateByPhone,
  findByConversation,
  updateSession,
  attachWhatsApp,
  addTurn,
  issueWebToken,
} from './sessions.js';

const log = (...a) => console.log(new Date().toISOString(), '[whatsapp]', ...a);

const svc = () => conversationsService();

/* ------------------------------------------------------------------ */
/* Envio                                                               */
/* ------------------------------------------------------------------ */

/**
 * Publica uma mensagem do bot na Conversation.
 * A Twilio entrega para todos os participantes menos o autor — ou seja, chega
 * no WhatsApp do cliente.
 */
export async function botSay(conversationSid, body, extraAttributes = {}) {
  const msg = await svc()
    .conversations(conversationSid)
    .messages.create({
      author: config.demo.botIdentity,
      body,
      attributes: JSON.stringify({ demo: 'calllink', role: 'bot', ...extraAttributes }),
    });
  return msg;
}

/**
 * Envia um template de Content API para o WhatsApp do cliente.
 *
 * Vai pela Messages API (e não pela Conversation) porque `ContentSid` só existe
 * ali. A resposta do cliente continua caindo na mesma Conversation.
 */
export async function sendTemplate({ to, contentSid, variables }) {
  const form = {
    To: normalizeWhatsApp(to),
    From: config.twilio.whatsappFrom,
    ContentSid: contentSid,
  };
  if (variables) form.ContentVariables = JSON.stringify(variables);

  return twilioFetch(`https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}/Messages.json`, {
    method: 'POST',
    form,
  });
}

/** Mensagem livre por WhatsApp (sujeita à janela de 24h). */
export async function sendFreeform({ to, body }) {
  return twilioFetch(`https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}/Messages.json`, {
    method: 'POST',
    form: { To: normalizeWhatsApp(to), From: config.twilio.whatsappFrom, Body: body },
  });
}

/* ------------------------------------------------------------------ */
/* Marcação da Conversation                                            */
/* ------------------------------------------------------------------ */

/**
 * Marca a Conversation como pertencente a esta demo.
 *
 * É por esta marca que o reset sabe o que pode limpar numa conta que também
 * hospeda Marisa, Bourbon e HCor. Sem ela, não tocamos em nada.
 */
async function markConversation(conversationSid, sessionId) {
  try {
    const conv = await svc().conversations(conversationSid).fetch();
    let attrs = {};
    try {
      attrs = JSON.parse(conv.attributes || '{}');
    } catch {
      attrs = {};
    }
    if (attrs.demoProject === config.demo.prefix && attrs.calllinkSessionId === sessionId) return attrs;

    const next = {
      ...attrs,
      demo: 'calllink',
      demoProject: config.demo.prefix,
      demoScenario: config.demo.scenario,
      calllinkSessionId: sessionId,
      channel: 'whatsapp',
    };
    await svc().conversations(conversationSid).update({ attributes: JSON.stringify(next) });
    return next;
  } catch (err) {
    log(`não foi possível marcar a conversation ${conversationSid}: ${String(err.message).slice(0, 90)}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Convites                                                            */
/* ------------------------------------------------------------------ */

const COPY = {
  ack: (nome, assunto) =>
    `Oi${nome ? `, ${nome}` : ''}! Entendi: ${assunto}. Já registrei o seu atendimento e estou com o contexto aqui.`,

  webInvite:
    'Posso continuar esse atendimento com você em nosso canal digital. ' +
    'Vou levar o contexto desta conversa para lá.',

  webInviteWithLink: (url) =>
    'Posso continuar esse atendimento com você em nosso canal digital. ' +
    `Vou levar o contexto desta conversa para lá.\n\nContinuar atendimento:\n${url}`,

  /* Corpo do CTA de voz. O botão "Ligar agora" vem do Content Template. */
  voiceCtaBody:
    'Se preferir, podemos continuar por voz aqui mesmo no WhatsApp. ' +
    'Toque em Ligar agora e eu levo todo o contexto do seu atendimento.',

  /* Caminho de TESTE — não é o convite da demo. */
  callIconHint:
    'Se preferir, podemos continuar por voz pelo WhatsApp. ' +
    'Toque no ícone de chamada no topo desta conversa para falar com a gente.',
};

/**
 * Convite do cenário 1 — migração para o Web Chat.
 *
 * A URL leva SÓ um token opaco: nenhum telefone, nome ou resumo trafega na
 * query string. O token é de curta duração e resolve para a sessão apenas no
 * servidor.
 *
 * Preferimos o template com botão URL quando `CALLLINK_WEBCHAT_CONTENT_SID`
 * estiver configurado; caso contrário, mensagem livre com o link (válida
 * dentro da janela de 24h, que é o caso quando o cliente acabou de escrever).
 */
export async function sendWebInvitation(session) {
  const token = issueWebToken(session.sessionId);
  const signed = issueHandoffToken({
    sessionId: session.sessionId,
    nonce: token.nonce,
    expiresAt: token.expiresAt,
  });
  const link = `${urls.webChat}?t=${encodeURIComponent(signed)}`;

  let result;
  let mode;

  if (config.content.webchatSid) {
    mode = 'template';
    result = await sendTemplate({
      to: session.customerPhone,
      contentSid: config.content.webchatSid,
      // O botão URL do template recebe o token como sufixo dinâmico.
      variables: { 1: session.customerName || 'cliente', 2: signed },
    });
  } else {
    mode = 'freeform';
    result = await sendFreeform({ to: session.customerPhone, body: COPY.webInviteWithLink(link) });
  }

  record(session.sessionId, 'WEB_INVITATION_SENT', {
    channel: 'whatsapp',
    mode,
    messageSid: result.sid,
    // O link contém o token — não vai para a timeline nem para o log.
    detail: mode === 'template' ? 'Template com botão URL' : 'Mensagem com link',
  });
  log(`convite web enviado · ${mode} · ${result.sid}`);

  return { mode, messageSid: result.sid, link, expiresAt: new Date(token.expiresAt).toISOString() };
}

/**
 * Convite do cenário 2 — WhatsApp Business Calling.
 *
 * Três caminhos REAIS e distintos. A diferença entre eles é QUEM INICIA a
 * ligação, e confundi-los foi um erro de implementação que este módulo corrige
 * explicitamente:
 *
 *   cta         PRINCIPAL. Content Template com action `VOICE_CALL` e título
 *               "Ligar agora". Quem inicia é o CONSUMIDOR, ao tocar no botão;
 *               a chamada entra em /voice/calllink/inbound. É o que o aceite
 *               P0.8/P0.9 exige.
 *
 *   permission  SECUNDÁRIO / EXPERIMENTAL. Action `VOICE_CALL_REQUEST`: pede
 *               permissão para que o NEGÓCIO ligue depois. Não é o cenário 2.
 *
 *   icon        FALLBACK DE TESTE. Mensagem livre orientando o uso do ícone de
 *               chamada do perfil. Não satisfaz o aceite — existe só para
 *               destravar um ensaio quando o CTA ainda não está disponível.
 */
export async function sendVoiceInvitation(session) {
  const mode = config.voice.wbcMode;

  /* ---------- Principal: CTA VOICE_CALL ---------- */
  if (mode === 'cta') {
    if (!config.content.voiceCtaSid) {
      record(session.sessionId, 'BLOCKED', {
        channel: 'whatsapp',
        reason: 'CALLLINK_VOICE_CTA_CONTENT_SID não configurado',
        detail: 'Template com action VOICE_CALL ausente',
      });
      throw new Error(
        'CALLLINK_VOICE_CTA_CONTENT_SID não configurado — o cenário 2 precisa de um Content Template ' +
          'com action VOICE_CALL. Rode: npm run calllink:provision'
      );
    }

    const result = await sendTemplate({
      to: session.customerPhone,
      contentSid: config.content.voiceCtaSid,
      variables: { 1: session.customerName || 'cliente' },
    });

    record(session.sessionId, 'VOICE_CTA_SENT', {
      channel: 'whatsapp',
      mode,
      action: 'VOICE_CALL',
      contentSid: config.content.voiceCtaSid,
      messageSid: result.sid,
      detail: 'CTA "Ligar agora" (o cliente inicia a chamada)',
    });
    log(`CTA de voz enviado · VOICE_CALL · ${config.content.voiceCtaSid} · ${result.sid}`);
    return { mode, action: 'VOICE_CALL', messageSid: result.sid, contentSid: config.content.voiceCtaSid };
  }

  /* ---------- Secundário: pedido de permissão ---------- */
  if (mode === 'permission') {
    if (!config.content.callPermissionSid) {
      record(session.sessionId, 'BLOCKED', {
        channel: 'whatsapp',
        reason: 'CALLLINK_CALL_PERMISSION_CONTENT_SID não configurado',
        detail: 'Template com action VOICE_CALL_REQUEST ausente',
      });
      throw new Error('CALLLINK_CALL_PERMISSION_CONTENT_SID não configurado — não há template de permissão para enviar.');
    }

    const result = await sendTemplate({
      to: session.customerPhone,
      contentSid: config.content.callPermissionSid,
      variables: { 1: session.customerName || 'cliente' },
    });

    record(session.sessionId, 'CALL_PERMISSION_REQUESTED', {
      channel: 'whatsapp',
      mode,
      action: 'VOICE_CALL_REQUEST',
      contentSid: config.content.callPermissionSid,
      messageSid: result.sid,
      detail: 'Pedido de permissão (o negócio liga depois)',
    });
    log(`pedido de permissão enviado · VOICE_CALL_REQUEST · ${result.sid}`);
    return { mode, action: 'VOICE_CALL_REQUEST', messageSid: result.sid, contentSid: config.content.callPermissionSid };
  }

  /* ---------- Teste: ícone de chamada do perfil ---------- */
  const result = await sendFreeform({ to: session.customerPhone, body: COPY.callIconHint });
  record(session.sessionId, 'CALL_ICON_HINT_SENT', {
    channel: 'whatsapp',
    mode,
    messageSid: result.sid,
    detail: 'Caminho de teste — ícone de chamada do perfil',
  });
  log(`orientação de ícone de chamada enviada (caminho de teste) · ${result.sid}`);
  return { mode, action: null, messageSid: result.sid };
}

/* ------------------------------------------------------------------ */
/* Webhook                                                             */
/* ------------------------------------------------------------------ */

/**
 * Cria/recupera a jornada a partir de uma mensagem do cliente e registra o
 * contexto: sessão, intenção, resumo, turno e eventos.
 *
 * Separado de `handleInboundMessage` porque esta parte NÃO fala com a Twilio —
 * é a mesma ingestão usada pelo endpoint interno de simulação, que monta a
 * jornada sem disparar mensagem cobrada. O que vem depois (responder, convidar)
 * é que toca a rede.
 *
 * @returns {{session:object, created:boolean, suppressed:boolean}}
 */
export function ingestCustomerMessage({ customerPhone, text, conversationSid = null, messageSid = null }) {
  const phone = normalizeWhatsApp(customerPhone);
  const body = String(text || '').trim();

  let session = conversationSid ? findByConversation(conversationSid) : null;
  let created = false;
  if (!session) {
    const r = getOrCreateByPhone({
      customerPhone: phone,
      customerName: samePhone(phone, config.demo.customerNumber) ? config.demo.customerName : null,
      originChannel: 'whatsapp',
    });
    session = r.session;
    created = r.created;
  }

  if (conversationSid) attachWhatsApp(session.sessionId, { conversationSid, address: phone });

  if (created) {
    record(session.sessionId, 'SESSION_CREATED', {
      channel: 'whatsapp',
      scenario: activeScenario().key,
      customerMasked: maskPhone(phone),
      detail: maskPhone(phone),
    });
  }

  record(session.sessionId, 'WHATSAPP_MESSAGE_RECEIVED', {
    channel: 'whatsapp',
    messageSid,
    preview: body.slice(0, 80),
    detail: body.slice(0, 60),
  });
  addTurn(session.sessionId, { channel: 'whatsapp', role: 'customer', text: body });

  /* Depois do handoff o bot se cala: a conversa é do agente humano. */
  if (session.handedOff) {
    record(session.sessionId, 'BOT_SUPPRESSED', { channel: 'whatsapp', detail: 'Handoff já realizado' });
    return { session, created, suppressed: true };
  }

  /* Intenção: classificada uma vez, no primeiro relato com conteúdo. */
  if (!session.intent) {
    const classified = classifyIntent(body);
    const intent = classified?.intent || 'general_inquiry';
    updateSession(session.sessionId, { intent });
    record(session.sessionId, 'INTENT_DETECTED', {
      channel: 'whatsapp',
      intent,
      source: classified?.source || 'default',
      detail: intentLabel(intent),
    });
  }
  updateSession(session.sessionId, { summary: buildSummary(session) });

  return { session, created, suppressed: false };
}

/**
 * Processa um evento `onMessageAdded` do Conversations Address.
 *
 * @returns {Promise<{action:string, [k:string]: any}>}
 */
export async function handleInboundMessage(payload, { log: l = log } = {}) {
  const conversationSid = payload.ConversationSid;
  const author = payload.Author;
  const body = (payload.Body || '').trim();

  if (!conversationSid) return { action: 'ignored', reason: 'sem ConversationSid' };

  // Só reagimos a mensagens vindas de um endereço WhatsApp (o cliente).
  // Mensagens do bot e do agente têm outro author — ignorar evita loop.
  if (!author || !String(author).startsWith('whatsapp:')) {
    return { action: 'ignored', reason: `author não é WhatsApp (${author})` };
  }

  const { session, created, suppressed } = ingestCustomerMessage({
    customerPhone: author,
    text: body,
    conversationSid,
    messageSid: payload.MessageSid,
  });

  if (created) await markConversation(conversationSid, session.sessionId);

  l(`inbound · sess=${session.sessionId} · de=${maskPhone(author)} · "${body.slice(0, 50)}"`);

  if (suppressed) {
    return { action: 'suppressed', reason: 'handoff já realizado', sessionId: session.sessionId };
  }

  /* Se a jornada já migrou de canal, o WhatsApp vira apenas registro: quem
   * conduz é o Web Chat ou a ligação. Não respondemos em dois canais ao mesmo
   * tempo — isso confundiria a demonstração e o cliente. */
  if (session.currentChannel !== 'whatsapp') {
    return {
      action: 'noted',
      reason: `jornada já está em ${session.currentChannel}`,
      sessionId: session.sessionId,
    };
  }

  /* Primeira resposta + convite, conforme o cenário selecionado. */
  const scenario = activeScenario();
  const ack = COPY.ack(session.customerName, intentLabel(session.intent).toLowerCase());

  await botSay(conversationSid, ack);
  record(session.sessionId, 'WHATSAPP_REPLY_SENT', { channel: 'whatsapp', detail: 'Confirmação de contexto' });
  addTurn(session.sessionId, { channel: 'whatsapp', role: 'agent', text: ack });

  try {
    if (scenario.key === 'WEB') {
      const invite = await sendWebInvitation(session);
      return { action: 'invited_web', sessionId: session.sessionId, ...invite };
    }
    const invite = await sendVoiceInvitation(session);
    return { action: 'invited_voice', sessionId: session.sessionId, ...invite };
  } catch (err) {
    record(session.sessionId, 'ERROR', {
      channel: 'whatsapp',
      reason: String(err.message).slice(0, 160),
      detail: 'Falha ao enviar convite',
    });
    l(`✗ falha no convite: ${err.message}`);
    return { action: 'invite_failed', sessionId: session.sessionId, reason: String(err.message).slice(0, 160) };
  }
}

/* ------------------------------------------------------------------ */
/* Prontidão do caminho inbound                                        */
/* ------------------------------------------------------------------ */

/**
 * Confere, SEM ALTERAR NADA, se o inbound de WhatsApp desta demo está pronto:
 * sender ONLINE e Conversations Address apontando para este backend.
 */
export async function inboundReadiness() {
  const out = {
    ok: false,
    sender: { address: config.twilio.whatsappFrom, status: null, online: false, voiceApplicationSid: null },
    address: null,
    issues: [],
  };

  try {
    const senders = await twilioFetch('https://messaging.twilio.com/v2/Channels/Senders?Channel=whatsapp&PageSize=50');
    const mine = (senders.senders || []).find((s) => s.sender_id === config.twilio.whatsappFrom);
    out.sender.status = mine?.status || 'NOT_FOUND';
    out.sender.online = mine?.status === 'ONLINE';
    out.sender.sid = mine?.sid || null;
    out.sender.voiceApplicationSid = mine?.configuration?.voice_application_sid || null;
    if (!out.sender.online) out.issues.push(`Sender WhatsApp não está ONLINE (${out.sender.status}).`);
  } catch (e) {
    out.issues.push(`sender: ${String(e.message).slice(0, 120)}`);
  }

  try {
    const addresses = await twilioFetch('https://conversations.twilio.com/v1/Configuration/Addresses?PageSize=50');
    const mine = (addresses.address_configurations || []).find(
      (a) => a.address === config.twilio.whatsappFrom && a.type === 'whatsapp'
    );

    if (!mine) {
      out.issues.push(
        `Não existe Conversations Address para ${config.twilio.whatsappFrom} — ` +
          'o inbound não criará Conversation. Rode: npm run calllink:provision'
      );
    } else {
      const auto = mine.auto_creation || {};
      out.address = {
        sid: mine.sid,
        enabled: Boolean(auto.enabled),
        type: auto.type,
        service: auto.conversation_service_sid,
        webhook: auto.webhook_url,
        filters: auto.webhook_filters,
        pointsHere: auto.webhook_url === urls.whatsappInbound,
      };
      if (!out.address.enabled) out.issues.push('Autocreation do Conversations Address está desabilitada.');
      if (out.address.type !== 'webhook') {
        out.issues.push(`Autocreation é do tipo "${out.address.type}", esperado "webhook".`);
      }
      if (out.address.service !== config.twilio.conversationsServiceSid) {
        out.issues.push('O Address aponta para outro Conversation Service — o Flex não verá a conversa.');
      }
      if (!out.address.pointsHere) {
        out.issues.push(`Webhook do Address é "${out.address.webhook}", esperado ${urls.whatsappInbound}.`);
      }
      if (!(out.address.filters || []).includes('onMessageAdded')) {
        out.issues.push('Filtro onMessageAdded ausente — o bot não receberá as mensagens.');
      }
    }
  } catch (e) {
    out.issues.push(`address: ${String(e.message).slice(0, 120)}`);
  }

  out.ok = out.issues.length === 0;
  return out;
}

/**
 * Estado real de um Content Template. Não infere nada: lê a Content API.
 *
 * Distingue `VOICE_CALL` (o consumidor liga) de `VOICE_CALL_REQUEST` (o negócio
 * liga depois) — confundir os dois foi exatamente o erro que esta demo corrigiu.
 */
export async function templateStatus(contentSid) {
  if (!contentSid) return { configured: false };
  try {
    const content = await contentApi.get(contentSid);
    const approval = await contentApi.approval(contentSid).catch(() => null);

    const types = Object.keys(content.types || {});
    const actions = types.flatMap((t) => content.types[t]?.actions || []);
    const voiceCall = actions.find((a) => a.type === 'VOICE_CALL') || null;

    return {
      configured: true,
      sid: contentSid,
      friendlyName: content.friendly_name,
      language: content.language,
      types,
      actions: actions.map((a) => ({ type: a.type, title: a.title || null, ttlMinutes: a.ttl_minutes || null })),
      buttonTypes: actions.map((a) => a.type),

      hasVoiceCall: Boolean(voiceCall),
      voiceCallTitle: voiceCall?.title || null,
      voiceCallTtlMinutes: voiceCall?.ttl_minutes || null,
      hasVoiceCallRequest: actions.some((a) => a.type === 'VOICE_CALL_REQUEST'),
      hasUrl: actions.some((a) => a.type === 'URL'),

      approvalStatus: approval?.whatsapp?.status || 'unknown',
      category: approval?.whatsapp?.category || null,
      rejectionReason: approval?.whatsapp?.rejection_reason || null,

      /**
       * Regra da Twilio/WhatsApp: um template com UM único botão pode ser
       * enviado em sessão mesmo sem aprovação. Como a jornada da Callink SEMPRE
       * começa com o cliente escrevendo para nós, a sessão de 24h está aberta
       * quando o CTA é enviado.
       */
      sendableInSession: actions.length === 1,
    };
  } catch (err) {
    return { configured: true, sid: contentSid, error: String(err.message).slice(0, 140) };
  }
}

/**
 * O template do CTA de voz serve ao cenário 2?
 *
 * Serve quando tem action `VOICE_CALL` e o título é o que o cliente deve ver.
 * Um template com `VOICE_CALL_REQUEST`, ou com título de pedido de permissão,
 * NÃO serve — mesmo que esteja aprovado.
 */
export function evaluateVoiceCta(status, { expectedTitle = 'Ligar agora' } = {}) {
  if (!status?.configured) {
    return { ok: false, reason: 'CALLLINK_VOICE_CTA_CONTENT_SID não configurado' };
  }
  if (status.error) return { ok: false, reason: status.error };
  if (!status.hasVoiceCall) {
    return {
      ok: false,
      reason: `sem action VOICE_CALL (tem: ${status.buttonTypes.join(', ') || 'nenhuma'})`,
    };
  }
  if (status.hasVoiceCallRequest) {
    return {
      ok: false,
      reason: 'o template mistura VOICE_CALL com VOICE_CALL_REQUEST — o WhatsApp exige um só tipo de action por mensagem em sessão',
    };
  }

  const title = (status.voiceCallTitle || '').trim();
  const titleOk = title.toLowerCase() === expectedTitle.toLowerCase();
  const enviavel = status.approvalStatus === 'approved' || status.sendableInSession;

  if (!enviavel) {
    return { ok: false, reason: `não aprovado e com ${status.actions.length} botões — não é enviável em sessão` };
  }

  return {
    ok: true,
    titleMatches: titleOk,
    title,
    sendability: status.approvalStatus === 'approved' ? 'aprovado' : 'em sessão (24h), sem aprovação',
    warning: titleOk ? null : `o botão diz "${title}", não "${expectedTitle}"`,
  };
}

export { participantBinding, COPY };

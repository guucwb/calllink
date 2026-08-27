#!/usr/bin/env node
/**
 * Smoke test da demo Callink.
 *
 * Três camadas, com escopos deliberadamente diferentes:
 *
 *   structural   funções puras — contexto, saudação, tokens, TwiML. Sem rede.
 *   integration  recursos REAIS da Twilio que não geram cobrança de mensagem
 *                nem de chamada: Conversation, Interaction, Task, WebSocket,
 *                webhook assinado. Tudo criado aqui é limpo no fim.
 *   live         só com --live: envia mensagem de WhatsApp de verdade.
 *
 * Por padrão NADA cobrado é disparado. Para a camada live:
 *   npm run calllink:smoke -- --live
 */

import WebSocket from 'ws';
import Twilio from 'twilio';
import { client, twilioFetch, conversationsService, listInteractionChannels, closeInteractionChannel, TR } from '../server/lib/twilio.js';
import { config, paths, urls } from '../server/lib/config.js';
import { signWsToken } from '../server/lib/wsauth.js';
import { issueHandoffToken } from '../server/lib/tokens.js';
import { banner, section, checklist, info, line, sleep, C } from './_ui.mjs';

const LIVE = process.argv.includes('--live');
const LOCAL = `http://localhost:${config.port}`;
const cl = checklist();

/* Recursos criados por este teste — todos removidos no fim. */
const cleanup = { conversations: [], tasks: [], interactions: [], sessionId: null };

banner(`CALLINK DEMO · SMOKE${LIVE ? ' (com camada LIVE)' : ''}`);
if (!LIVE) info('Camada live desligada: nenhuma mensagem nem chamada será cobrada. Use --live para incluí-la.');

/** POST assinado como se fosse a Twilio — exercita a validação de assinatura. */
async function twilioPost(path, params) {
  const url = `${config.publicBaseUrl}${path}`;
  const signature = Twilio.getExpectedTwilioSignature(config.twilio.authToken, url, params);
  const res = await fetch(`${LOCAL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20000),
  });
  return { status: res.status, body: await res.text() };
}

const api = (path, init) =>
  fetch(`${LOCAL}${path}`, { ...init, signal: AbortSignal.timeout(25000) }).then(async (r) => ({
    status: r.status,
    json: await r.json().catch(() => null),
  }));

/* ================================================================== */
/* Pré-condição                                                       */
/* ================================================================== */

const health = await fetch(`${LOCAL}/health`, { signal: AbortSignal.timeout(5000) })
  .then((r) => r.json())
  .catch(() => null);

if (!health) {
  console.log(`${C.red}Backend fora do ar.${C.reset} Rode "npm run dev" e tente de novo.\n`);
  process.exit(1);
}

/* ================================================================== */
/* STRUCTURAL                                                         */
/* ================================================================== */
section('structural');

const { createSession, attachWhatsApp, attachWeb, attachVoice, addTurn, updateSession, markHandoff, journeyLabel, getSession } =
  await import('../server/lib/sessions.js');
const { greeting, buildSummary, wantsHuman } = await import('../server/lib/agent.js');
const { buildInboundTwiml, buildEnqueueTwiml } = await import('../server/lib/twiml.js');
const { buildTaskAttributes } = await import('../server/lib/flex.js');

{
  const s = createSession({ customerPhone: '+5541000000000', customerName: 'Teste', originChannel: 'whatsapp' });
  addTurn(s.sessionId, { channel: 'whatsapp', role: 'customer', text: 'cobrança na fatura' });
  updateSession(s.sessionId, { intent: 'billing_question' });
  attachWeb(s.sessionId, { conversationSid: 'CHfake', identity: 'x' });

  const g = greeting(s, 'web');
  if (/WhatsApp/i.test(g) && /cobran[çc]a/i.test(g)) cl.pass('Saudação carrega o contexto do WhatsApp', `"${g.slice(0, 58)}…"`);
  else cl.fail('Saudação carrega o contexto do WhatsApp', g);

  const a = buildTaskAttributes(s, { channelType: 'chat', conversationSid: 'CHfake' });
  const faltando = ['calllinkSessionId', 'journey', 'intent', 'summary', 'originChannel', 'currentChannel'].filter((k) => !a[k]);
  if (!faltando.length) cl.pass('Atributos da task completos', `${Object.keys(a).length} campos · journey=${a.journey}`);
  else cl.fail('Atributos da task completos', `faltando: ${faltando.join(', ')}`);

  const twiml = buildInboundTwiml({ callSid: 'CAsmoke', sessionId: s.sessionId });
  if (!/welcomeGreeting/i.test(twiml) && /<Connect action=/.test(twiml)) {
    cl.pass('TwiML sem saudação duplicada', 'sem welcomeGreeting · com <Connect action>');
  } else {
    cl.fail('TwiML sem saudação duplicada', 'welcomeGreeting presente ou <Connect action> ausente');
  }

  const enq = buildEnqueueTwiml({ workflowSid: 'WWx', taskAttributes: a });
  if (/<Enqueue workflowSid="WWx">/.test(enq) && !/<Dial/.test(enq)) {
    cl.pass('Handoff enfileira sem originar chamada', '<Enqueue> sem <Dial>');
  } else {
    cl.fail('Handoff enfileira sem originar chamada', enq.slice(0, 80));
  }

  if (wantsHuman('quero falar com alguém') && !wantsHuman('quero entender a cobrança')) {
    cl.pass('Gatilho de humano é determinístico', 'reconhece o pedido e não gera falso positivo');
  } else {
    cl.fail('Gatilho de humano é determinístico', 'comportamento inesperado');
  }
}

/* ================================================================== */
/* INTEGRATION · cenário 1                                            */
/* ================================================================== */
section('integration · cenário 1 (WhatsApp → Web → Flex)');

const webchat = await import('../server/lib/webchat.js');

/* A jornada nasce DENTRO do processo do servidor: as sessões vivem em memória
 * lá, não aqui. Só o transporte da primeira mensagem é simulado — o webhook
 * real de WhatsApp responderia enviando mensagem cobrada, e isso é da camada
 * live. Conversation, Interaction, Task e WebSocket a seguir são reais. */
const seed = await api('/internal/calllink/simulate-inbound', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    phone: config.demo.customerNumber || '+5541999999999',
    text: 'Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.',
  }),
});

if (seed.status !== 200 || !seed.json?.sessionId) {
  cl.fail('CalllinkSession criada', `HTTP ${seed.status} ${JSON.stringify(seed.json).slice(0, 90)}`);
  console.log(`\n${C.red}Sem jornada não há o que testar.${C.reset}\n`);
  process.exit(1);
}

const sessionId = seed.json.sessionId;
cleanup.sessionId = sessionId;
cl.pass('CalllinkSession criada', `${sessionId} · intenção=${seed.json.intent}`);

if (seed.json.intent === 'billing_question') {
  cl.pass('Intenção classificada a partir do relato', 'billing_question');
} else {
  cl.fail('Intenção classificada a partir do relato', String(seed.json.intent));
}

/* Token assinado emitido pelo servidor + abertura da sessão web pela API real. */
const signedToken = seed.json.signedToken;

const open = await api('/api/calllink/web/session', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: signedToken }),
});

if (open.status === 200 && open.json?.sessionId === sessionId) {
  cl.pass('Token de migração resolve a jornada', `${open.json.journey} · ${open.json.intentLabel}`);
} else {
  cl.fail('Token de migração resolve a jornada', `HTTP ${open.status} ${JSON.stringify(open.json).slice(0, 90)}`);
}

if (/WhatsApp/i.test(open.json?.messages?.[0]?.body || '')) {
  cl.pass('Web Chat abre com o contexto do WhatsApp', `"${open.json.messages[0].body.slice(0, 56)}…"`);
} else {
  cl.fail('Web Chat abre com o contexto do WhatsApp', JSON.stringify(open.json?.messages || []).slice(0, 90));
}

const badToken = await api('/api/calllink/web/session', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: `${signedToken.slice(0, -4)}zzzz` }),
});
if (badToken.status === 401) cl.pass('Token forjado é rejeitado', `HTTP 401 · ${badToken.json?.message}`);
else cl.fail('Token forjado é rejeitado', `HTTP ${badToken.status}`);

const detalhe = await api(`/api/calllink/sessions/${sessionId}`);
const conversationSid = detalhe.json?.session?.web?.conversationSid;
if (conversationSid?.startsWith('CH')) {
  cleanup.conversations.push(conversationSid);
  cl.pass('Conversation REAL criada', conversationSid);
} else {
  cl.fail('Conversation REAL criada', 'nenhuma conversation vinculada à jornada');
}

/* A saudação precisa estar NA Conversation, e ser uma só. */
if (conversationSid) {
  const msgs = await conversationsService().conversations(conversationSid).messages.list({ limit: 20 });
  const saudacoes = msgs.filter((m) => {
    try {
      return JSON.parse(m.attributes || '{}').greeting === true;
    } catch {
      return false;
    }
  });
  if (saudacoes.length === 1 && /WhatsApp/i.test(saudacoes[0].body)) {
    cl.pass('Uma única saudação, com contexto', `"${saudacoes[0].body.slice(0, 56)}…"`);
  } else {
    cl.fail('Uma única saudação, com contexto', `${saudacoes.length} saudação(ões) na conversa`);
  }

  /* Reabrir com o mesmo token não pode cumprimentar de novo. */
  await api('/api/calllink/web/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: signedToken }),
  });
  const depois = await conversationsService().conversations(conversationSid).messages.list({ limit: 20 });
  const saud2 = depois.filter((m) => {
    try {
      return JSON.parse(m.attributes || '{}').greeting === true;
    } catch {
      return false;
    }
  });
  if (saud2.length === 1) cl.pass('Reabrir a página não repete a saudação', `ainda ${saud2.length} saudação`);
  else cl.fail('Reabrir a página não repete a saudação', `virou ${saud2.length}`);
}

/* Mensagem do cliente → IA responde na Conversation real. */
const msg1 = await api('/api/calllink/web/message', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId: sessionId, text: 'Apareceu um valor que eu não reconheço.' }),
});
if (msg1.status === 200 && msg1.json?.action === 'replied') {
  cl.pass('IA respondeu no Web Chat', `fonte=${msg1.json.source} · ${msg1.json.messageSid}`);
} else {
  cl.fail('IA respondeu no Web Chat', `HTTP ${msg1.status} ${JSON.stringify(msg1.json).slice(0, 90)}`);
}

/* Pedido de humano → handoff REAL. */
const msg2 = await api('/api/calllink/web/message', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId: sessionId, text: 'quero falar com alguém' }),
});

if (msg2.json?.action === 'handed_off' && msg2.json.taskSid) {
  cleanup.interactions.push(msg2.json.interactionSid);
  cleanup.tasks.push(msg2.json.taskSid);
  cl.pass('Handoff REAL para o Flex', `interaction=${msg2.json.interactionSid} · task=${msg2.json.taskSid}`);
} else {
  cl.fail('Handoff REAL para o Flex', JSON.stringify(msg2.json).slice(0, 140));
}

if (msg2.json?.verification?.ok) {
  cl.pass('Task relida com o contexto completo', `queue=${msg2.json.verification.queue} · status=${msg2.json.verification.assignmentStatus}`);
} else if (msg2.json?.verification) {
  cl.fail('Task relida com o contexto completo', `faltando: ${msg2.json.verification.missing?.join(', ')}`);
}

/* Depois do handoff a IA precisa CALAR. */
const msg3 = await api('/api/calllink/web/message', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId: sessionId, text: 'ainda estou aqui' }),
});
if (msg3.json?.action === 'forwarded_to_agent') {
  cl.pass('IA silenciada após o handoff', 'a mensagem vai para o agente, sem resposta do bot');
} else {
  cl.fail('IA silenciada após o handoff', `action=${msg3.json?.action}`);
}

/* A timeline precisa contar a mesma história. */
const eventos = await api(`/api/calllink/events/${sessionId}`);
const tipos = (eventos.json?.events || []).map((e) => e.type);
const esperados = ['WEB_SESSION_OPENED', 'WEB_CONVERSATION_CREATED', 'GREETING_SENT', 'HUMAN_HANDOFF_REQUESTED', 'FLEX_INTERACTION_CREATED', 'TASK_CREATED', 'BOT_SUPPRESSED'];
const faltando = esperados.filter((t) => !tipos.includes(t));
if (!faltando.length) cl.pass('Timeline registrou a jornada', `${tipos.length} eventos · ${esperados.length}/${esperados.length} marcos`);
else cl.fail('Timeline registrou a jornada', `faltando: ${faltando.join(', ')}`);

const umaSaudacao = tipos.filter((t) => t === 'GREETING_SENT').length;
if (umaSaudacao === 1) cl.pass('GREETING_SENT ocorreu uma única vez', `${umaSaudacao}×`);
else cl.fail('GREETING_SENT ocorreu uma única vez', `${umaSaudacao}×`);

/* ================================================================== */
/* INTEGRATION · cenário 2                                            */
/* ================================================================== */
section('integration · cenário 2 (WhatsApp → Voice → Flex)');

const CALL_SID = `CAsmoke${Date.now().toString(36).padStart(25, '0')}`.slice(0, 34);

/* Nova jornada de WhatsApp, agora migrando para voz — também semeada dentro
 * do processo do servidor. */
const VOICE_PHONE = '+5541900000001';
const seedVoz = await api('/internal/calllink/simulate-inbound', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    phone: VOICE_PHONE,
    text: 'Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.',
    withToken: false,
  }),
});

if (seedVoz.status !== 200) {
  cl.fail('Jornada de voz criada', `HTTP ${seedVoz.status}`);
}
const voiceSessionId = seedVoz.json?.sessionId;

/* Webhook de voz assinado — como a Twilio faria ao receber a chamada. */
const inbound = await twilioPost(paths.voiceInbound, {
  CallSid: CALL_SID,
  From: `whatsapp:${VOICE_PHONE}`,
  To: config.twilio.whatsappFrom,
  CallStatus: 'ringing',
  Direction: 'inbound',
});

if (inbound.status === 200 && /<ConversationRelay/.test(inbound.body)) {
  cl.pass('Webhook de voz devolve ConversationRelay', `HTTP 200 · ${inbound.body.length} bytes`);
} else {
  cl.fail('Webhook de voz devolve ConversationRelay', `HTTP ${inbound.status} ${inbound.body.slice(0, 90)}`);
}

if (/<Connect action="[^"]*\/voice\/calllink\/handoff"/.test(inbound.body)) {
  cl.pass('<Connect action> preserva a MESMA chamada', 'action aponta para /voice/calllink/handoff');
} else {
  cl.fail('<Connect action> preserva a MESMA chamada', 'action ausente ou incorreto');
}

const sessionParam = inbound.body.match(/name="calllinkSessionId" value="([^"]+)"/)?.[1];
if (sessionParam === voiceSessionId) {
  cl.pass('A chamada foi correlacionada à jornada do WhatsApp', sessionParam);
} else {
  cl.fail('A chamada foi correlacionada à jornada do WhatsApp', `parâmetro=${sessionParam}`);
}

/* Assinatura inválida precisa ser rejeitada. */
const semAssinatura = await fetch(`${LOCAL}${paths.voiceInbound}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ CallSid: 'CAx', From: 'whatsapp:+1', To: 'whatsapp:+2' }).toString(),
}).then((r) => r.status);
if (semAssinatura === 403) cl.pass('Webhook de voz exige assinatura', 'sem X-Twilio-Signature → 403');
else cl.fail('Webhook de voz exige assinatura', `HTTP ${semAssinatura}`);

/* WebSocket: setup → saudação única → pedido de humano → end. */
const { t, s } = signWsToken(CALL_SID);
const wsUrl = `ws://localhost:${config.port}${paths.ws}?${new URLSearchParams({ c: CALL_SID, t, s })}`;

const conversa = await new Promise((resolve) => {
  const ws = new WebSocket(wsUrl);
  const recebidas = [];
  let textoAtual = '';
  const falas = [];
  let handoffData = null;
  let etapa = 0;

  const timer = setTimeout(() => {
    ws.terminate();
    resolve({ falas, handoffData, recebidas, timeout: true });
  }, 30000);

  ws.on('open', () => {
    ws.send(
      JSON.stringify({
        type: 'setup',
        callSid: CALL_SID,
        from: `whatsapp:${VOICE_PHONE}`,
        to: config.twilio.whatsappFrom,
        sessionId: 'VXsmoke',
        customParameters: { calllinkSessionId: voiceSessionId },
      })
    );
  });

  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    recebidas.push(m.type);

    if (m.type === 'text') {
      textoAtual += m.token;
      if (m.last) {
        falas.push(textoAtual.trim());
        textoAtual = '';

        if (etapa === 0) {
          etapa = 1;
          // Segundo `setup`: simula reconexão do Relay. NÃO pode cumprimentar de novo.
          ws.send(
            JSON.stringify({
              type: 'setup',
              callSid: CALL_SID,
              from: `whatsapp:${VOICE_PHONE}`,
              to: config.twilio.whatsappFrom,
              customParameters: { calllinkSessionId: voiceSessionId },
            })
          );
          setTimeout(
            () => ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'quero falar com alguém', last: true })),
            700
          );
        }
      }
    }

    if (m.type === 'end') {
      handoffData = JSON.parse(m.handoffData);
      clearTimeout(timer);
      ws.close();
      resolve({ falas, handoffData, recebidas });
    }
  });

  ws.on('error', () => {
    clearTimeout(timer);
    resolve({ falas, handoffData, recebidas, error: true });
  });
});

if (conversa.falas.length && /WhatsApp/i.test(conversa.falas[0]) && /cobran[çc]a/i.test(conversa.falas[0])) {
  cl.pass('Saudação de voz com contexto do WhatsApp', `"${conversa.falas[0].slice(0, 58)}…"`);
} else {
  cl.fail('Saudação de voz com contexto do WhatsApp', conversa.falas[0]?.slice(0, 80) || '(nenhuma fala)');
}

const diag = await api(`/api/calllink/diagnostics/${CALL_SID}`);
if (diag.json?.GREETING_COUNT >= 2 && diag.json?.greetings?.filter((g) => g.allowed).length === 1) {
  cl.pass('Setup repetido NÃO repete a saudação', `${diag.json.WS_SETUP_COUNT} setups · 1 saudação emitida de ${diag.json.GREETING_COUNT} tentativas`);
} else if (diag.json?.GREETING_COUNT === 1) {
  cl.warn('Setup repetido NÃO repete a saudação', 'o segundo setup não chegou a tempo — não foi possível provar');
} else {
  cl.fail('Setup repetido NÃO repete a saudação', JSON.stringify(diag.json).slice(0, 120));
}

if (conversa.handoffData?.calllinkSessionId === voiceSessionId) {
  cl.pass('Relay encerrou com handoffData da jornada', `motivo=${conversa.handoffData.reason}`);
} else {
  cl.fail('Relay encerrou com handoffData da jornada', JSON.stringify(conversa.handoffData));
}

/* O <Connect action> chamando de volta: precisa devolver <Enqueue>. */
const handoff = await twilioPost(paths.voiceHandoff, {
  CallSid: CALL_SID,
  From: `whatsapp:${VOICE_PHONE}`,
  To: config.twilio.whatsappFrom,
  CallStatus: 'in-progress',
  HandoffData: JSON.stringify(conversa.handoffData || { reason: 'human_handoff', calllinkSessionId: voiceSessionId }),
});

if (handoff.status === 200 && /<Enqueue workflowSid="WW/.test(handoff.body)) {
  const wf = handoff.body.match(/workflowSid="(WW[a-f0-9]+)"/)?.[1];
  cl.pass('Handoff enfileira a MESMA chamada', `<Enqueue> workflow=${wf}`);
} else {
  cl.fail('Handoff enfileira a MESMA chamada', `HTTP ${handoff.status} ${handoff.body.slice(0, 100)}`);
}

if (!/<Dial/.test(handoff.body)) cl.pass('Nenhuma chamada nova é originada', 'o TwiML de handoff não tem <Dial>');
else cl.fail('Nenhuma chamada nova é originada', '<Dial> presente no handoff');

const atributos = handoff.body.match(/<Task[^>]*>(.*?)<\/Task>/s)?.[1];
if (atributos) {
  const a = JSON.parse(atributos.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  const ok = a.calllinkSessionId === voiceSessionId && a.journey?.includes('voice') && a.summary;
  if (ok) cl.pass('A task de voz leva a jornada', `journey=${a.journey} · call_sid=${a.call_sid}`);
  else cl.fail('A task de voz leva a jornada', JSON.stringify(a).slice(0, 120));
}

/* Depois do handoff, a IA não fala mais nem por voz. */
const depoisDoHandoff = (await api(`/api/calllink/sessions/${voiceSessionId}`)).json?.session;
if (depoisDoHandoff?.handedOff) cl.pass('Jornada marcada como handed off', `motivo=${depoisDoHandoff.handoffReason}`);
else cl.fail('Jornada marcada como handed off', 'a IA continuaria respondendo');

/* ================================================================== */
/* LIVE                                                               */
/* ================================================================== */
section('live');

if (!LIVE) {
  cl.skip('Envio real de WhatsApp', 'pulado — use --live para incluir (mensagem cobrada)');
} else if (!config.demo.customerNumber) {
  cl.fail('Envio real de WhatsApp', 'CALLLINK_DEMO_CUSTOMER_NUMBER vazio');
} else {
  /* O envio precisa acontecer no processo do SERVIDOR, onde a jornada vive. */
  const r1 = await api('/internal/calllink/send-invitation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, kind: 'web' }),
  });
  if (r1.status === 200) cl.pass('Convite de Web Chat enviado', `${r1.json.mode} · ${r1.json.messageSid}`);
  else cl.fail('Convite de Web Chat enviado', JSON.stringify(r1.json).slice(0, 140));

  const r2 = await api('/internal/calllink/send-invitation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: voiceSessionId, kind: 'voice' }),
  });
  if (r2.status === 200) cl.pass('Convite de voz enviado', `${r2.json.mode} · ${r2.json.messageSid}`);
  else cl.fail('Convite de voz enviado', JSON.stringify(r2.json).slice(0, 140));
}

/* ================================================================== */
/* Limpeza                                                            */
/* ================================================================== */
section('limpeza');

for (const taskSid of cleanup.tasks) {
  let done = false;
  for (const status of ['canceled', 'completed']) {
    try {
      await twilioFetch(`${TR}/Tasks/${taskSid}`, {
        method: 'POST',
        form: { AssignmentStatus: status, Reason: 'Callink smoke test' },
      });
      done = true;
      break;
    } catch {
      /* tenta o próximo */
    }
  }
  info(`task ${taskSid}: ${done ? 'encerrada' : 'não foi possível encerrar'}`);
}

for (const sid of cleanup.interactions) {
  try {
    const channels = await listInteractionChannels(sid);
    for (const ch of channels.channels || []) {
      if (ch.status !== 'closed') await closeInteractionChannel(sid, ch.sid);
    }
    info(`interaction ${sid}: canais fechados`);
  } catch {
    info(`interaction ${sid}: já encerrada ou em setup`);
  }
}

await sleep(800);

for (const sid of cleanup.conversations) {
  try {
    await conversationsService().conversations(sid).remove();
    info(`conversation ${sid}: removida`);
  } catch (e) {
    info(`conversation ${sid}: ${String(e.message).slice(0, 70)}`);
  }
}

await fetch(`${LOCAL}/internal/calllink/reset`, { method: 'POST' }).catch(() => {});
info('estado local limpo');

/* ================================================================== */
/* Veredito                                                           */
/* ================================================================== */
line();
const total = cl.results.length;
const falhas = cl.failed;
const avisos = cl.warned;

if (!falhas.length) {
  console.log(`${C.green}${C.bold}SMOKE OK${C.reset}   ${C.dim}${total - avisos.length - cl.results.filter((r) => r.status === 'skip').length}/${total} checks com evidência${C.reset}`);
  if (avisos.length) console.log(`${C.yellow}${avisos.length} aviso(s)${C.reset}`);
  if (!LIVE) console.log(`${C.dim}Camada live não executada. Para incluí-la: npm run calllink:smoke -- --live${C.reset}`);
} else {
  console.log(`${C.red}${C.bold}SMOKE FALHOU${C.reset}   ${C.dim}${falhas.length} de ${total}${C.reset}`);
  falhas.forEach((f) => console.log(`  ${C.red}✘${C.reset} ${f.label} — ${f.evidence}`));
  process.exitCode = 1;
}
line();

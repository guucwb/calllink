#!/usr/bin/env node
/**
 * E2E assistido da demo Callink.
 *
 * Há coisas que NENHUM script consegue provar sozinho: que a mensagem chegou no
 * WhatsApp, que o botão de chamada apareceu, que o áudio saiu, que o agente
 * ouviu. Este script conduz a jornada real, espera pelos eventos que dependem
 * de você e reporta o que foi comprovado — com SID, não com "funciona".
 *
 *   npm run calllink:e2e            → cenário ativo, sem enviar nada cobrado
 *   npm run calllink:e2e -- --live  → envia o convite real por WhatsApp
 *
 * Sem `--live` o script explica o roteiro e verifica o ambiente; ele NÃO
 * inventa evidência de coisa que não aconteceu.
 */

import { config } from '../server/lib/config.js';
import { recordLiveValidation } from '../server/lib/live-validation.js';
import { maskPhone } from '../server/lib/phone.js';
import { banner, section, ok, fail, warn, info, line, ask, waitFor, C } from './_ui.mjs';

const LIVE = process.argv.includes('--live');
const LOCAL = `http://localhost:${config.port}`;

const api = (path, init) =>
  fetch(`${LOCAL}${path}`, { ...init, signal: AbortSignal.timeout(20000) }).then(async (r) => ({
    status: r.status,
    json: await r.json().catch(() => null),
  }));

const evidencia = [];
const falhas = [];

const registrar = (label, valor) => {
  evidencia.push({ label, valor });
  ok(label, valor);
};

/** Falha de item live: registrada para bloquear a gravação no fim. */
const naoComprovado = (label, motivo) => {
  falhas.push(`${label} — ${motivo}`);
  fail(label, motivo);
};

banner(`CALLINK DEMO · E2E${LIVE ? ' (LIVE)' : ' (dry-run)'}`);

/* ================= Pré-condições ================= */
section('Pré-condições');

const health = await api('/health');
if (health.status !== 200) {
  fail('Backend fora do ar', 'rode "npm run dev"');
  process.exit(1);
}
ok('Backend', `porta ${health.json.port} · cenário ${health.json.scenario}`);

const ready = await api('/api/calllink/readiness');
const wa = ready.json?.whatsapp;
const flex = ready.json?.flex;

if (!wa?.ok) {
  fail('WhatsApp inbound não está pronto', (wa?.issues || []).join(' · '));
  info('Rode: npm run calllink:provision');
  process.exit(1);
}
ok('WhatsApp inbound', 'apontando para esta demo');

if (!flex?.agentsAvailable) {
  warn('Nenhum agente Available no Flex', 'a task vai ficar na fila — abra o Flex e fique Available');
} else {
  ok('Agente Available', flex.agentNames.join(', '));
}

const cenario = (await api('/api/calllink/scenario')).json.active;
info(`Cenário ativo: ${cenario.label}`);
info(`Telefone da demo: ${maskPhone(config.demo.customerNumber)}`);

if (!LIVE) {
  line();
  section('Roteiro (dry-run — nada foi enviado)');
  if (cenario.key === 'WEB') {
    info('1. Envie pelo WhatsApp para ' + config.twilio.whatsappFrom + ':');
    info('   "Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura."');
    info('2. Você recebe o convite com o link do atendimento digital.');
    info('3. Abra o link: o chat cumprimenta citando o WhatsApp e a cobrança.');
    info('4. Escreva "quero falar com alguém".');
    info('5. A task aparece no Flex com a jornada WhatsApp → Web.');
    info('6. Aceite no Flex e responda: a mensagem chega no chat do cliente.');
  } else {
    info('1. Envie pelo WhatsApp para ' + config.twilio.whatsappFrom + ' o mesmo relato.');
    info('2. Você recebe o CTA de voz com o botão "Ligar agora".');
    info(
      {
        cta: '3. Toque em "Ligar agora" — VOCÊ inicia a chamada de WhatsApp.',
        permission: '3. [modo secundário] Toque no botão de permissão; depois o negócio liga para você.',
        icon: '3. [modo de teste] Toque no ícone de chamada no topo da conversa.',
      }[config.voice.wbcMode]
    );
    info('4. A IA atende já sabendo do WhatsApp e da cobrança.');
    info('5. Diga "quero falar com alguém".');
    info('6. A MESMA chamada vai para o Flex. Aceite e fale.');
  }
  line();
  console.log(`${C.dim}Para conduzir com envio real: npm run calllink:e2e -- --live${C.reset}\n`);
  console.log('Live validation: NOT RUN\n');
  process.exit(0);
}

/* ================= LIVE ================= */
line();
warn('Camada LIVE', 'a partir daqui mensagens reais de WhatsApp serão enviadas (cobradas)');
if (!(await ask('Continuar?'))) {
  line();
  console.log('Live validation: NOT RUN\n');
  process.exit(0);
}

section('1 · Mensagem inicial do cliente');
info(`Envie AGORA pelo WhatsApp do ${maskPhone(config.demo.customerNumber)} para ${config.twilio.whatsappFrom}:`);
info('  "Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura."');

const jornada = await waitFor(
  'a mensagem chegar no webhook',
  async () => {
    const r = await api('/api/calllink/journeys?limit=5');
    return (r.json?.journeys || []).find((j) => j.intent) || null;
  },
  { timeoutMs: 300000, intervalMs: 3000 }
);

registrar('WhatsApp inbound recebido', `session=${jornada.sessionId} · intenção=${jornada.intent}`);

const detalhe = await api(`/api/calllink/sessions/${jornada.sessionId}`);
registrar('CalllinkSession correlacionando a jornada', detalhe.json.session.journey);

if (cenario.key === 'VOICE' && config.voice.wbcMode === 'cta') {
  if (jornada.voiceCtaSent) {
    registrar('CTA VOICE_CALL enviado', `"Ligar agora" · ${config.content.voiceCtaSid}`);
  } else {
    naoComprovado('CTA VOICE_CALL enviado', 'o webhook não registrou VOICE_CTA_SENT');
  }
} else if (jornada.invitationSent) {
  registrar('Convite enviado pelo WhatsApp', cenario.key === 'WEB' ? 'link do Web Chat' : 'convite de voz');
} else {
  naoComprovado('Convite enviado', 'o webhook não registrou WEB_INVITATION_SENT nem VOICE_CTA_SENT');
}

/* ---------------- Cenário 1 ---------------- */
if (cenario.key === 'WEB') {
  section('2 · Web Chat');
  info('Abra o link que chegou no WhatsApp.');

  const aberta = await waitFor(
    'a página do chat abrir',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.webOpened ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );

  registrar('Web session aberta', aberta.session.web.conversationSid);
  registrar('Conversation real', aberta.session.web.conversationSid);

  const g = aberta.journey.greetingCount;
  if (g === 1) registrar('Saudação única no Web Chat', `${g} GREETING_SENT`);
  else naoComprovado('Saudação única no Web Chat', `${g} saudações`);

  if (aberta.journey.contextPreserved) registrar('Contexto preservado', 'WhatsApp → Web com intenção e resumo');
  else naoComprovado('Contexto preservado', 'a projeção não considera o contexto preservado');

  section('3 · Handoff para o Flex');
  info('No chat, escreva: "quero falar com alguém"');

  const handoff = await waitFor(
    'o handoff criar a task',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.taskSid ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );

  registrar('Flex Interaction criada', handoff.journey.interactionSid);
  registrar('Task criada', handoff.journey.taskSid);

  const task = await api(`/api/calllink/task/${handoff.journey.taskSid}`);
  if (task.json?.ok) registrar('Contexto na task', `journey=${task.json.attributes.journeyLabel} · ${task.json.queue}`);
  else naoComprovado('Contexto na task', `faltando: ${task.json?.missing?.join(', ')}`);

  section('4 · Agente');
  info('Aceite a task no Flex e responda alguma coisa ao cliente.');

  const aceita = await waitFor(
    'o agente aceitar',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.agentAccepted ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );
  registrar('Agente aceitou', aceita.journey.taskSid);

  const respondeu = await ask('A sua mensagem de agente apareceu no chat do cliente?');
  if (respondeu) registrar('Agente responde no Web Chat', 'confirmado visualmente');
  else naoComprovado('Agente responde no Web Chat', 'não confirmado');

  const calou = await ask('A IA parou de responder depois do handoff?');
  if (calou) registrar('IA silenciada após o handoff', 'confirmado visualmente');
  else naoComprovado('IA silenciada após o handoff', 'a IA continuou respondendo');
}

/* ---------------- Cenário 2 ---------------- */
if (cenario.key === 'VOICE') {
  section('2 · WhatsApp Business Calling');
  info(
    {
      cta: 'Toque no botão "Ligar agora" da mensagem — é VOCÊ quem inicia a chamada.',
      permission: '[modo secundário] Conceda a permissão; o negócio é quem liga depois.',
      icon: '[modo de teste] Toque no ícone de chamada no topo da conversa.',
    }[config.voice.wbcMode]
  );

  if (config.voice.wbcMode !== 'cta') {
    warn('Modo não-CTA', 'este caminho NÃO satisfaz o aceite P0.8/P0.9 — use CALLLINK_WBC_MODE=cta');
  }

  const chamada = await waitFor(
    'a chamada entrar no webhook de voz',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.session?.voice?.callSid ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );

  registrar('Chamada do WhatsApp recebida', chamada.session.voice.callSid);

  const conectado = await waitFor(
    'o ConversationRelay conectar',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.relayConnected ? r.json : null;
    },
    { timeoutMs: 120000, intervalMs: 2000 }
  );
  registrar('ConversationRelay conectado', conectado.session.voice.callSid);

  const diag = await api(`/api/calllink/diagnostics/${chamada.session.voice.callSid}`);
  const emitidas = diag.json?.greetings?.filter((g) => g.allowed).length ?? 0;
  if (emitidas === 1) {
    registrar('Saudação única', `${diag.json.WS_SETUP_COUNT} setup(s) · ${emitidas} saudação emitida`);
  } else {
    naoComprovado('Saudação única', `${emitidas} saudações emitidas`);
  }

  const ouviu = await ask('A IA citou o WhatsApp e a cobrança na saudação?');
  if (ouviu) registrar('Contexto do WhatsApp na voz', 'confirmado auditivamente');
  else naoComprovado('Contexto do WhatsApp na voz', 'não confirmado');

  section('3 · Handoff de voz');
  info('Diga: "quero falar com alguém"');

  const task = await waitFor(
    'a task de voz ser criada',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.taskSid ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );
  registrar('Task de voz criada', task.journey.taskSid);

  const attrs = await api(`/api/calllink/task/${task.journey.taskSid}`);
  if (attrs.json?.attributes?.call_sid === chamada.session.voice.callSid) {
    registrar('MESMA chamada encaminhada', `call_sid=${attrs.json.attributes.call_sid}`);
  } else {
    naoComprovado('MESMA chamada encaminhada', `call_sid da task=${attrs.json?.attributes?.call_sid}`);
  }

  section('4 · Agente');
  info('Aceite a chamada no Flex.');

  const aceita = await waitFor(
    'o agente aceitar',
    async () => {
      const r = await api(`/api/calllink/sessions/${jornada.sessionId}`);
      return r.json?.journey?.agentAccepted ? r.json : null;
    },
    { timeoutMs: 300000, intervalMs: 2500 }
  );
  registrar('Agente aceitou', aceita.journey.taskSid);

  const audio = await ask('Você conseguiu conversar com o cliente pelo Flex (áudio nos dois sentidos)?');
  if (audio) registrar('Agente atende por WebRTC', 'confirmado auditivamente');
  else naoComprovado('Agente atende por WebRTC', 'não confirmado');

  const contexto = await ask('O contexto (nome, jornada, motivo, resumo) apareceu para o agente?');
  if (contexto) registrar('Contexto visível para o agente', 'confirmado visualmente');
  else naoComprovado('Contexto visível para o agente', 'não confirmado');
}

/* ================= Relatório ================= */
line();
section('Evidência');
evidencia.forEach((e) => console.log(`  ${e.label}: ${C.dim}${e.valor}${C.reset}`));

/* Só gravamos a validação quando NADA falhou: um registro parcial faria o
 * preflight dizer READY FOR DEMO sem que a jornada tenha fechado. */
line();
if (falhas.length) {
  console.log(`${C.red}Live validation: INCOMPLETA${C.reset} — ${falhas.length} item(ns) não comprovado(s):`);
  falhas.forEach((f) => console.log(`  ✘ ${f}`));
  console.log('\nNada foi gravado em docs/live-validation.json.\n');
  process.exitCode = 1;
} else {
  const registro = recordLiveValidation(cenario.key, { evidence: evidencia });
  console.log(`${C.green}${C.bold}LIVE VALIDATED${C.reset} · cenário ${cenario.key}`);
  console.log(`Gravado em docs/live-validation.json às ${registro.validatedAt}`);
  console.log(`Itens comprovados: ${evidencia.length}`);
  console.log('\nRode "npm run calllink:preflight" — o cenário deve virar READY FOR DEMO.\n');
}

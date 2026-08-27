/**
 * Continuidade de contexto — o critério de aceite central da demo.
 *
 * A tese: o cliente começa no WhatsApp, migra de canal e NÃO precisa explicar
 * o problema de novo. Estes testes exercem a jornada em memória, sem rede.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  createSession,
  getOrCreateByPhone,
  findByPhone,
  findByCall,
  findByConversation,
  updateSession,
  attachWhatsApp,
  attachWeb,
  attachVoice,
  attachFlex,
  addTurn,
  markHandoff,
  issueWebToken,
  resolveWebToken,
  journeyLabel,
  journeyKey,
  aiContext,
  safeSession,
  clearSessions,
} from '../server/lib/sessions.js';
import { greeting, buildSummary, wantsHuman, classifyIntent, intentLabel } from '../server/lib/agent.js';
import { buildTaskAttributes } from '../server/lib/flex.js';
import { setPersistence, record, projectJourney, clearAll } from '../server/lib/events.js';

setPersistence(false);

const PHONE = '+5541999990000';

/** Jornada que começou no WhatsApp com a frase do roteiro. */
function jornadaWhatsApp() {
  const s = createSession({ customerPhone: PHONE, customerName: 'Gustavo', originChannel: 'whatsapp' });
  attachWhatsApp(s.sessionId, { conversationSid: 'CHwhats', address: `whatsapp:${PHONE}` });
  addTurn(s.sessionId, {
    channel: 'whatsapp',
    role: 'customer',
    text: 'Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.',
  });
  updateSession(s.sessionId, { intent: 'billing_question' });
  updateSession(s.sessionId, { summary: buildSummary(s) });
  return s;
}

beforeEach(() => {
  clearSessions();
  clearAll();
});

describe('CalllinkSession · identidade da jornada', () => {
  test('tem o contexto mínimo pedido', () => {
    const s = jornadaWhatsApp();
    for (const campo of [
      'sessionId',
      'customerPhone',
      'customerName',
      'intent',
      'summary',
      'originChannel',
      'currentChannel',
      'createdAt',
      'updatedAt',
    ]) {
      assert.ok(s[campo], `contexto mínimo sem "${campo}"`);
    }
  });

  test('o mesmo telefone não cria duas jornadas', () => {
    const a = getOrCreateByPhone({ customerPhone: PHONE });
    const b = getOrCreateByPhone({ customerPhone: `whatsapp:${PHONE}` });
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.equal(a.session.sessionId, b.session.sessionId);
  });

  test('é encontrável por telefone, conversation e callSid', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    attachVoice(s.sessionId, { callSid: 'CA123' });

    assert.equal(findByPhone(PHONE)?.sessionId, s.sessionId);
    assert.equal(findByConversation('CHwhats')?.sessionId, s.sessionId);
    assert.equal(findByConversation('CHweb')?.sessionId, s.sessionId);
    assert.equal(findByCall('CA123')?.sessionId, s.sessionId);
  });

  test('os canais são interações relacionadas, não a mesma Conversation', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    assert.notEqual(s.whatsapp.conversationSid, s.web.conversationSid);
    assert.equal(s.whatsapp.conversationSid, 'CHwhats');
    assert.equal(s.web.conversationSid, 'CHweb');
  });

  test('updateSession não apaga contexto já capturado', () => {
    const s = jornadaWhatsApp();
    updateSession(s.sessionId, { intent: null, customerName: '', summary: undefined });
    assert.equal(s.intent, 'billing_question');
    assert.equal(s.customerName, 'Gustavo');
    assert.ok(s.summary);
  });
});

describe('continuidade · WhatsApp → Web', () => {
  test('a jornada registra o caminho percorrido', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    assert.deepEqual(s.channelPath, ['whatsapp', 'web']);
    assert.equal(journeyLabel(s), 'WhatsApp → Web');
    assert.equal(journeyKey(s), 'whatsapp_web_flex');
    assert.equal(s.currentChannel, 'web');
    assert.equal(s.originChannel, 'whatsapp');
  });

  test('a saudação do Web Chat cita o WhatsApp e o assunto', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    const g = greeting(s, 'web');
    assert.match(g, /WhatsApp/i);
    assert.match(g, /cobran[çc]a/i);
    assert.match(g, /fatura/i);
  });

  test('a IA recebe o que o cliente disse no WhatsApp', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    const ctx = aiContext(s);
    assert.equal(ctx.intent, 'billing_question');
    assert.equal(ctx.originChannel, 'whatsapp');
    assert.equal(ctx.currentChannel, 'web');
    assert.ok(ctx.whatsappMessages.some((m) => /cobran[çc]a/i.test(m)), 'o relato original precisa chegar à IA');
  });
});

describe('continuidade · WhatsApp → Voz', () => {
  test('a jornada de voz é reconhecida como whatsapp_voice', () => {
    const s = jornadaWhatsApp();
    attachVoice(s.sessionId, { callSid: 'CA1' });
    assert.deepEqual(s.channelPath, ['whatsapp', 'whatsapp_voice']);
    assert.equal(journeyLabel(s), 'WhatsApp → WhatsApp Voice');
    assert.equal(journeyKey(s), 'whatsapp_whatsapp_voice_flex');
  });

  test('a saudação de voz é equivalente à do Web, no mesmo contexto', () => {
    const s = jornadaWhatsApp();
    attachVoice(s.sessionId, { callSid: 'CA1' });
    const g = greeting(s, 'voice');
    assert.match(g, /Gustavo/);
    assert.match(g, /WhatsApp/i);
    assert.match(g, /cobran[çc]a na sua fatura/i);
    assert.match(g, /Como posso ajudar/i);
  });

  test('existe UMA fonte de saudação para os dois canais', async () => {
    // Se alguém criar um segundo emissor, este teste não pega — mas o de
    // twiml.test.js pega o caso concreto que já aconteceu (welcomeGreeting).
    const mod = await import('../server/lib/agent.js');
    assert.equal(typeof mod.greeting, 'function');
    const s = jornadaWhatsApp();
    assert.notEqual(greeting(s, 'web'), greeting(s, 'voice'), 'os canais adaptam o texto…');
    for (const canal of ['web', 'voice']) {
      assert.match(greeting(s, canal), /WhatsApp/i, '…mas ambos carregam a origem');
    }
  });
});

describe('handoff · o cliente não repete o problema', () => {
  test('os atributos da task levam a jornada inteira (web)', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'web-1' });
    markHandoff(s.sessionId, 'customer_requested_human');
    updateSession(s.sessionId, { summary: buildSummary(s) });

    const a = buildTaskAttributes(s, { channelType: 'chat', conversationSid: 'CHweb' });

    assert.equal(a.demo, 'calllink');
    assert.equal(a.calllinkSessionId, s.sessionId);
    assert.equal(a.customerName, 'Gustavo');
    assert.equal(a.originChannel, 'whatsapp');
    assert.equal(a.currentChannel, 'web');
    assert.equal(a.journey, 'whatsapp_web_flex');
    assert.equal(a.journeyLabel, 'WhatsApp → Web');
    assert.equal(a.intent, 'billing_question');
    assert.equal(a.conversationSid, 'CHweb');
    assert.match(a.summary, /WhatsApp/i);
    assert.match(a.summary, /Migrou para Web Chat/i);
    assert.match(a.summary, /Solicitou atendimento humano/i);
  });

  test('os atributos da task de voz vinculam o CallSid', () => {
    const s = jornadaWhatsApp();
    attachVoice(s.sessionId, { callSid: 'CA987' });
    markHandoff(s.sessionId, 'customer_requested_human');
    updateSession(s.sessionId, { summary: buildSummary(s) });

    const a = buildTaskAttributes(s, { channelType: 'voice', callSid: 'CA987' });

    assert.equal(a.channelType, 'voice');
    assert.equal(a.call_sid, 'CA987', 'o Flex Voice casa task e mídia pelo call_sid');
    assert.equal(a.callSid, 'CA987');
    assert.equal(a.journey, 'whatsapp_whatsapp_voice_flex');
    assert.match(a.summary, /Migrou para voz pelo WhatsApp/i);
  });

  test('o resumo descreve a jornada, não um texto genérico', () => {
    const s = jornadaWhatsApp();
    attachWeb(s.sessionId, { conversationSid: 'CHweb', identity: 'w' });
    markHandoff(s.sessionId, 'customer_requested_human');
    const resumo = buildSummary(s);
    assert.match(resumo, /Cliente iniciou atendimento no WhatsApp/);
    assert.match(resumo, /Cobran[çc]a na fatura/);
    assert.match(resumo, /cobran[çc]a que apareceu na minha fatura/, 'o relato original vai junto');
  });

  test('markHandoff é idempotente e preserva o motivo original', () => {
    const s = jornadaWhatsApp();
    markHandoff(s.sessionId, 'customer_requested_human');
    const at = s.handoffAt;
    markHandoff(s.sessionId, 'outro_motivo');
    assert.equal(s.handoffReason, 'customer_requested_human');
    assert.equal(s.handoffAt, at);
  });

  test('depois do handoff a jornada fica marcada para silenciar a IA', () => {
    const s = jornadaWhatsApp();
    assert.equal(s.handedOff, false);
    markHandoff(s.sessionId, 'customer_requested_human');
    assert.equal(s.handedOff, true);
    assert.equal(aiContext(s).handedOff, true);
  });
});

describe('detecção de pedido humano', () => {
  const pedidos = [
    'quero falar com alguém',
    'quero falar com atendente',
    'prefiro uma pessoa',
    'me transfere',
    'quero falar com um humano',
    'me transfere para um atendente por favor',
    'não quero falar com robô',
    'pode me transferir para um especialista?',
  ];

  for (const frase of pedidos) {
    test(`reconhece: "${frase}"`, () => assert.ok(wantsHuman(frase)));
  }

  const naoPedidos = [
    'quero entender essa cobrança',
    'a fatura veio errada',
    'obrigado, era só isso',
    'qual o valor?',
  ];

  for (const frase of naoPedidos) {
    test(`não confunde: "${frase}"`, () => assert.ok(!wantsHuman(frase)));
  }
});

describe('classificação de intenção', () => {
  test('a frase do roteiro vira billing_question', () => {
    const r = classifyIntent('Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.');
    assert.equal(r.intent, 'billing_question');
    assert.equal(intentLabel(r.intent), 'Cobrança na fatura');
  });

  test('sem correspondência, não inventa intenção', () => {
    assert.equal(classifyIntent('bom dia'), null);
  });
});

describe('token de migração para o Web Chat', () => {
  test('resolve para a sessão certa', () => {
    const s = jornadaWhatsApp();
    const t = issueWebToken(s.sessionId);
    const r = resolveWebToken(s.sessionId, t.nonce);
    assert.equal(r.ok, true);
    assert.equal(r.session.sessionId, s.sessionId);
  });

  test('nonce divergente é rejeitado', () => {
    const s = jornadaWhatsApp();
    issueWebToken(s.sessionId);
    assert.equal(resolveWebToken(s.sessionId, 'outro').ok, false);
  });

  test('token expirado é rejeitado', () => {
    const s = jornadaWhatsApp();
    const t = issueWebToken(s.sessionId, { ttlMs: -1 });
    const r = resolveWebToken(s.sessionId, t.nonce);
    assert.equal(r.ok, false);
    assert.match(r.reason, /expirado/);
  });

  test('recarregar a página com o mesmo token continua valendo', () => {
    const s = jornadaWhatsApp();
    const t = issueWebToken(s.sessionId);
    assert.equal(resolveWebToken(s.sessionId, t.nonce).ok, true);
    assert.equal(resolveWebToken(s.sessionId, t.nonce).ok, true);
  });
});

describe('privacidade', () => {
  test('safeSession nunca devolve o telefone completo', () => {
    const s = jornadaWhatsApp();
    const safe = JSON.stringify(safeSession(s));
    assert.ok(!safe.includes(PHONE), 'telefone completo vazou');
    assert.match(safeSession(s).customerPhone, /\*\*\*\*/);
  });

  test('a projeção da jornada não carrega telefone', () => {
    const s = jornadaWhatsApp();
    record(s.sessionId, 'SESSION_CREATED', { channel: 'whatsapp', customerMasked: '+5541****0000' });
    const p = JSON.stringify(projectJourney(s.sessionId));
    assert.ok(!p.includes(PHONE));
  });
});

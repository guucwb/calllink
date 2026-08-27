/**
 * TwiML e greeting guard.
 *
 * O teste mais importante deste arquivo é o da saudação: o bug de saudação
 * duplicada já aconteceu em outra demo desta conta e a causa foi ter DOIS
 * emissores (welcomeGreeting no TwiML + saudação no backend). Aqui isso vira
 * uma falha de teste, não uma descoberta em cima do palco.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { buildInboundTwiml, buildEnqueueTwiml, buildApologyTwiml, buildWsUrl } from '../server/lib/twiml.js';
import { verifyWsToken, signWsToken } from '../server/lib/wsauth.js';
import { noteSetup, claimGreeting, diagnosticsOf, clearGuards } from '../server/lib/greeting-guard.js';
import { urls, config } from '../server/lib/config.js';

describe('TwiML de entrada', () => {
  const twiml = buildInboundTwiml({ callSid: 'CAtest123', sessionId: 'cls_abc' });

  test('NÃO contém welcomeGreeting — existe um único emissor de saudação', () => {
    assert.ok(!/welcomeGreeting/i.test(twiml), 'welcomeGreeting + saudação no relay = a pessoa ouve duas vezes');
  });

  test('usa <Connect action> — é o que mantém a MESMA chamada', () => {
    assert.match(twiml, /<Connect action="[^"]*\/voice\/calllink\/handoff"/);
    assert.match(twiml, /method="POST"/);
  });

  test('conecta ao ConversationRelay com wss:// e token', () => {
    assert.match(twiml, /<ConversationRelay/);
    assert.match(twiml, /url="wss:\/\/[^"]*\/ws\/calllink\?/);
    assert.match(twiml, /c=CAtest123/);
  });

  test('permite interrupção e detecção de DTMF', () => {
    assert.match(twiml, /interruptible="speech"/);
    assert.match(twiml, /dtmfDetection="true"/);
  });

  test('passa a sessão como parâmetro — o contexto chega junto com a chamada', () => {
    assert.match(twiml, /name="calllinkSessionId" value="cls_abc"/);
    assert.match(twiml, /name="scenario" value="calllink-channel-orchestration"/);
  });

  test('não origina chamada nova em lugar nenhum', () => {
    assert.ok(!/<Dial/.test(twiml), 'a jornada de voz não disca para ninguém');
  });

  test('é XML válido gerado pelo SDK, não string concatenada', () => {
    assert.match(twiml, /^<\?xml version="1\.0" encoding="UTF-8"\?><Response>/);
    assert.match(twiml, /<\/Response>$/);
  });
});

describe('TwiML de handoff', () => {
  const attrs = { demoScenario: config.demo.scenario, calllinkSessionId: 'cls_1', name: 'Gustavo' };
  const twiml = buildEnqueueTwiml({ workflowSid: 'WWtest', taskAttributes: attrs });

  test('usa <Enqueue workflowSid> com <Task> — padrão do Flex Voice', () => {
    assert.match(twiml, /<Enqueue workflowSid="WWtest">/);
    assert.match(twiml, /<Task /);
  });

  test('leva os atributos serializados para a task', () => {
    assert.match(twiml, /calllinkSessionId/);
    assert.match(twiml, /Gustavo/);
  });

  test('mantém a chamada viva — nada de Hangup', () => {
    assert.ok(!/<Hangup/.test(twiml));
  });
});

describe('TwiML de erro', () => {
  test('fala com a pessoa em vez de deixar a linha muda', () => {
    const t = buildApologyTwiml();
    assert.match(t, /<Say/);
    assert.match(t, /<Hangup/);
    assert.match(t, /language="pt-BR"/);
  });
});

describe('autenticação do WebSocket', () => {
  test('a URL carrega token assinado', () => {
    const url = buildWsUrl('CAxyz');
    assert.ok(url.startsWith('wss://'));
    const q = new URL(url).searchParams;
    assert.equal(q.get('c'), 'CAxyz');
    assert.ok(q.get('t'));
    assert.ok(q.get('s'));
  });

  test('o Auth Token NUNCA aparece na URL', () => {
    const url = buildWsUrl('CAxyz');
    assert.ok(!url.includes(process.env.TWILIO_AUTH_TOKEN));
  });

  test('token válido é aceito', () => {
    const { t, s } = signWsToken('CAok');
    assert.equal(verifyWsToken({ c: 'CAok', t, s }).valid, true);
  });

  test('assinatura de outra chamada é rejeitada', () => {
    const { t, s } = signWsToken('CAok');
    const r = verifyWsToken({ c: 'CAoutro', t, s });
    assert.equal(r.valid, false);
    assert.match(r.reason, /assinatura/);
  });

  test('token expirado é rejeitado', () => {
    const antigo = Date.now() - 11 * 60 * 1000;
    const { t, s } = signWsToken('CAold', antigo);
    const r = verifyWsToken({ c: 'CAold', t, s });
    assert.equal(r.valid, false);
    assert.match(r.reason, /expirado/);
  });

  test('parâmetros ausentes são rejeitados', () => {
    assert.equal(verifyWsToken({}).valid, false);
    assert.equal(verifyWsToken({ c: 'CA' }).valid, false);
  });
});

describe('greeting guard', () => {
  beforeEach(() => clearGuards());

  test('a primeira saudação é permitida', () => {
    const r = claimGreeting('CA1', 'ws_setup');
    assert.equal(r.allowed, true);
    assert.equal(r.sequence, 1);
  });

  test('a segunda é NEGADA — setup repetido não cumprimenta de novo', () => {
    claimGreeting('CA1', 'ws_setup');
    const r = claimGreeting('CA1', 'ws_setup');
    assert.equal(r.allowed, false);
    assert.equal(r.sequence, 2);
  });

  test('a tentativa negada continua registrada — expõe a segunda fonte', () => {
    claimGreeting('CA1', 'ws_setup');
    claimGreeting('CA1', 'outra_fonte_qualquer');
    const d = diagnosticsOf('CA1');
    assert.equal(d.greetingCount, 2, 'as duas tentativas ficam no diagnóstico');
    assert.equal(d.greetingsEmitted, 1, 'mas só uma virou fala');
    assert.deepEqual(d.greetings.map((g) => g.source), ['ws_setup', 'outra_fonte_qualquer']);
  });

  test('chamadas diferentes são independentes', () => {
    assert.equal(claimGreeting('CA1', 'ws_setup').allowed, true);
    assert.equal(claimGreeting('CA2', 'ws_setup').allowed, true);
  });

  test('conta os setups recebidos', () => {
    noteSetup('CA1');
    noteSetup('CA1');
    assert.equal(diagnosticsOf('CA1').setupCount, 2);
  });

  test('sem registro, não inventa diagnóstico', () => {
    assert.equal(diagnosticsOf('CAinexistente'), null);
  });
});

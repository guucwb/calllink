/**
 * WhatsApp Business Calling — a distinção entre os dois action types.
 *
 * Este arquivo existe por causa de um erro conceitual real na primeira versão
 * desta demo: `VOICE_CALL` e `VOICE_CALL_REQUEST` foram tratados como se fossem
 * a mesma coisa.
 *
 * Não são:
 *
 *   VOICE_CALL          o CONSUMIDOR toca no botão e LIGA para o negócio.
 *                       É o caminho do cenário 2 (P0.8/P0.9).
 *
 *   VOICE_CALL_REQUEST  pede PERMISSÃO para que o NEGÓCIO ligue depois.
 *                       Caminho secundário, não serve ao cenário 2.
 *
 * Referência: https://www.twilio.com/docs/content/twilio-call-to-action
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVoiceCta } from '../server/lib/whatsapp.js';
import { config } from '../server/lib/config.js';

/** Molde do que a Content API devolve, para não depender de rede nos testes. */
const template = (over = {}) => ({
  configured: true,
  sid: 'HXtest',
  friendlyName: 'calllink_voice_cta_ligar_agora',
  language: 'pt_BR',
  types: ['twilio/call-to-action'],
  actions: [{ type: 'VOICE_CALL', title: 'Ligar agora', ttlMinutes: '10080' }],
  buttonTypes: ['VOICE_CALL'],
  hasVoiceCall: true,
  voiceCallTitle: 'Ligar agora',
  voiceCallTtlMinutes: '10080',
  hasVoiceCallRequest: false,
  hasUrl: false,
  approvalStatus: 'unsubmitted',
  category: null,
  sendableInSession: true,
  ...over,
});

describe('CTA de voz · action type', () => {
  test('VOICE_CALL com título "Ligar agora" é aceito', () => {
    const v = evaluateVoiceCta(template());
    assert.equal(v.ok, true);
    assert.equal(v.titleMatches, true);
    assert.equal(v.title, 'Ligar agora');
  });

  test('VOICE_CALL_REQUEST NÃO serve ao cenário 2', () => {
    const v = evaluateVoiceCta(
      template({
        actions: [{ type: 'VOICE_CALL_REQUEST', title: null, ttlMinutes: null }],
        buttonTypes: ['VOICE_CALL_REQUEST'],
        hasVoiceCall: false,
        voiceCallTitle: null,
        hasVoiceCallRequest: true,
      })
    );
    assert.equal(v.ok, false);
    assert.match(v.reason, /sem action VOICE_CALL/);
  });

  test('misturar os dois tipos é rejeitado — o WhatsApp exige um só por mensagem em sessão', () => {
    const v = evaluateVoiceCta(
      template({
        actions: [
          { type: 'VOICE_CALL', title: 'Ligar agora' },
          { type: 'VOICE_CALL_REQUEST', title: null },
        ],
        buttonTypes: ['VOICE_CALL', 'VOICE_CALL_REQUEST'],
        hasVoiceCallRequest: true,
        sendableInSession: false,
      })
    );
    assert.equal(v.ok, false);
    assert.match(v.reason, /VOICE_CALL_REQUEST/);
  });

  test('template sem nenhuma action é rejeitado', () => {
    const v = evaluateVoiceCta(
      template({ actions: [], buttonTypes: [], hasVoiceCall: false, voiceCallTitle: null, sendableInSession: false })
    );
    assert.equal(v.ok, false);
  });

  test('sem SID configurado, diz exatamente qual variável falta', () => {
    const v = evaluateVoiceCta({ configured: false });
    assert.equal(v.ok, false);
    assert.match(v.reason, /CALLLINK_VOICE_CTA_CONTENT_SID/);
  });
});

describe('CTA de voz · título customer-facing', () => {
  test('"Aceitar chamada" passa como enviável mas AVISA sobre o texto', () => {
    // É o caso dos templates que já existiam na conta: action certa, texto de
    // pedido de permissão. Enviável, mas não é o que o cliente deve ler.
    const v = evaluateVoiceCta(template({ voiceCallTitle: 'Aceitar chamada' }));
    assert.equal(v.ok, true);
    assert.equal(v.titleMatches, false);
    assert.match(v.warning, /Aceitar chamada/);
    assert.match(v.warning, /Ligar agora/);
  });

  test('a comparação de título ignora caixa', () => {
    assert.equal(evaluateVoiceCta(template({ voiceCallTitle: 'ligar agora' })).titleMatches, true);
  });
});

describe('CTA de voz · enviabilidade', () => {
  test('um botão, sem aprovação: enviável em sessão', () => {
    const v = evaluateVoiceCta(template({ approvalStatus: 'unsubmitted', sendableInSession: true }));
    assert.equal(v.ok, true);
    assert.match(v.sendability, /em sessão/);
  });

  test('aprovado: enviável sempre', () => {
    const v = evaluateVoiceCta(template({ approvalStatus: 'approved' }));
    assert.equal(v.ok, true);
    assert.equal(v.sendability, 'aprovado');
  });

  test('vários botões sem aprovação: NÃO é enviável', () => {
    const v = evaluateVoiceCta(
      template({
        actions: [
          { type: 'VOICE_CALL', title: 'Ligar agora' },
          { type: 'VOICE_CALL', title: 'Depois' },
        ],
        approvalStatus: 'unsubmitted',
        sendableInSession: false,
      })
    );
    assert.equal(v.ok, false);
    assert.match(v.reason, /não é enviável em sessão/);
  });
});

describe('modos de WBC', () => {
  test('o modo configurado é um dos três conhecidos', () => {
    assert.ok(['cta', 'permission', 'icon'].includes(config.voice.wbcMode));
  });

  test('o padrão da demo é o CTA — o caminho do aceite', () => {
    assert.equal(config.voice.wbcMode, 'cta', 'a apresentação precisa rodar em modo cta');
  });

  test('"inbound" continua aceito como sinônimo de cta', async () => {
    // Nome antigo, de antes de separarmos os dois action types.
    const antes = process.env.CALLLINK_WBC_MODE;
    process.env.CALLLINK_WBC_MODE = 'inbound';
    const { config: recarregado } = await import(`../server/lib/config.js?legacy=${Date.now()}`);
    assert.equal(recarregado.voice.wbcMode, 'cta');
    process.env.CALLLINK_WBC_MODE = antes;
  });

  test('o modo cta exige o Content SID do CTA', () => {
    assert.ok(config.content.voiceCtaSid, 'CALLLINK_VOICE_CTA_CONTENT_SID precisa estar definido');
    assert.match(config.content.voiceCtaSid, /^HX[0-9a-f]{32}$/);
  });

  test('CTA e permissão são variáveis SEPARADAS', () => {
    assert.notEqual(
      config.content.voiceCtaSid,
      config.content.callPermissionSid || null,
      'os dois caminhos não podem apontar para o mesmo template'
    );
  });
});

describe('eventos da timeline distinguem os caminhos', () => {
  test('há um evento próprio para cada action type', async () => {
    const { EVENT_TYPES } = await import('../server/lib/events.js');
    assert.ok(EVENT_TYPES.VOICE_CTA_SENT, 'falta VOICE_CTA_SENT');
    assert.ok(EVENT_TYPES.CALL_PERMISSION_REQUESTED, 'falta CALL_PERMISSION_REQUESTED');
    assert.notEqual(EVENT_TYPES.VOICE_CTA_SENT.label, EVENT_TYPES.CALL_PERMISSION_REQUESTED.label);
    assert.match(EVENT_TYPES.VOICE_CTA_SENT.label, /CTA/);
    assert.match(EVENT_TYPES.CALL_PERMISSION_REQUESTED.label, /permission/i);
  });

  test('não sobrou o evento genérico que confundia os dois', async () => {
    const { EVENT_TYPES } = await import('../server/lib/events.js');
    assert.equal(EVENT_TYPES.VOICE_INVITATION_SENT, undefined);
  });

  test('a projeção separa CTA de pedido de permissão', async () => {
    const { setPersistence, record, projectJourney, clearAll } = await import('../server/lib/events.js');
    setPersistence(false);
    clearAll();

    record('cls_cta', 'SESSION_CREATED', { channel: 'whatsapp' });
    record('cls_cta', 'VOICE_CTA_SENT', { channel: 'whatsapp', action: 'VOICE_CALL' });
    const p = projectJourney('cls_cta');

    assert.equal(p.voiceCtaSent, true);
    assert.equal(p.callPermissionRequested, false);
    assert.equal(p.invitationSent, true);
    assert.equal(p.stage, 'invited_voice');
    clearAll();
  });
});

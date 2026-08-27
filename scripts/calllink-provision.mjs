#!/usr/bin/env node
/**
 * Provisiona a demo Callink.
 *
 * Toca em QUATRO lugares, todos registrados em CALLLINK_RESOURCES.json:
 *   1. TaskRouter — fila e workflow DEDICADOS (criados, nunca reaproveitados
 *      de outra demo)
 *   2. Conversations Address do sender da Callink — inbound do WhatsApp
 *   3. TwiML App DEDICADO — destino do WhatsApp Business Calling
 *   4. `voice_application_sid` do sender — só o PONTEIRO, para o app acima
 *
 * O que NÃO toca, de propósito: o sender e o Address da Marisa, qualquer
 * IncomingPhoneNumber, Studio Flows, Messaging Services, configuração do Flex,
 * workers, e o TwiML App de terceiro que hoje está no sender — criamos o nosso
 * em vez de reescrever o dele.
 *
 * Idempotente: rodar duas vezes não cria duplicata nem perde o valor original.
 *
 * Rollback: npm run calllink:restore -- --yes
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { client, conversationsApi, sendersApi, twilioFetch, basicAuth } from '../server/lib/twilio.js';
import { config, urls, validateConfig, FOREIGN } from '../server/lib/config.js';
import { provision as provisionRouting } from '../server/lib/routing.js';
import { recordCreated, recordModified, loadResources, saveResources } from '../server/lib/resources.js';
import { banner, section, ok, warn, fail, info, line } from './_ui.mjs';

const STATE_FILE = join(process.cwd(), 'docs', 'calllink-original-state.json');
const APP_NAME = 'Callink WBC Voice (Demo)';
const SUBMIT_APPROVAL = process.argv.includes('--submit-approval');

/** A Content API é JSON, não form-encoded como o resto da Twilio. */
async function contentJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: basicAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) throw new Error(`Content API ${res.status}: ${json.message || text.slice(0, 200)}`);
  return json;
}

banner('Callink · provisionamento');

/* ================= Pré-condições ================= */

if (!existsSync(STATE_FILE)) {
  fail('docs/calllink-original-state.json não existe');
  info('Sem snapshot não há caminho de volta. Rode primeiro: npm run calllink:inventory');
  process.exit(1);
}
const snapshot = JSON.parse(await readFile(STATE_FILE, 'utf8'));

const check = validateConfig();
if (!check.ok) {
  fail('Configuração inválida — nada foi alterado');
  check.issues.forEach((i) => info(`- ${i}`));
  process.exit(1);
}
check.warnings.forEach((w) => warn(w));

/* Trava de segurança: jamais provisionar sobre o sender da Marisa. */
if (config.twilio.whatsappFrom === FOREIGN.marisaWhatsApp) {
  fail('O sender configurado é o da demo Marisa — abortando');
  process.exit(1);
}

/* ================= 1. TaskRouter ================= */
section('TaskRouter');
const routing = await provisionRouting({ log: (m) => info(m) });
ok('Fila da Callink', routing.queueSid);
ok('Workflow da Callink', routing.workflowSid);

const data = await loadResources();
data.accountSid = config.twilio.accountSid;
await saveResources(data);

/* ================= 2. Conversations Address ================= */
section('WhatsApp inbound (Conversations Address)');

const form = {
  'AutoCreation.Enabled': 'true',
  'AutoCreation.Type': 'webhook',
  'AutoCreation.WebhookUrl': urls.whatsappInbound,
  'AutoCreation.WebhookMethod': 'POST',
  'AutoCreation.WebhookFilters': ['onMessageAdded'],
  'AutoCreation.ConversationServiceSid': config.twilio.conversationsServiceSid,
};

const addresses = await conversationsApi.listAddresses();
const existing = (addresses.address_configurations || []).find(
  (a) => a.address === config.twilio.whatsappFrom && a.type === 'whatsapp'
);

if (existing) {
  const auto = existing.auto_creation || {};
  if (auto.type === 'webhook' && auto.webhook_url === urls.whatsappInbound) {
    ok('Address já aponta para esta demo', `${existing.sid} → ${urls.whatsappInbound}`);
  } else {
    info(`antes : ${auto.type === 'webhook' ? auto.webhook_url : `Studio ${auto.studio_flow_sid}`}`);
    const updated = await conversationsApi.updateAddress(existing.sid, form);
    await recordModified({
      sid: existing.sid,
      type: 'ConversationsAddressConfiguration',
      field: 'autoCreation',
      // O valor original vem do SNAPSHOT, nunca do estado atual: rodar o
      // provision duas vezes não pode gravar o nosso valor como "original".
      previousValue: snapshot.addressConfiguration?.autoCreation || null,
      newValue: { type: 'webhook', webhookUrl: urls.whatsappInbound },
      restoreCommand: 'npm run calllink:restore -- --yes',
    });
    ok('Address atualizado', `${updated.sid} → ${updated.auto_creation?.webhook_url}`);
  }
} else {
  const created = await conversationsApi.createAddress({
    Type: 'whatsapp',
    Address: config.twilio.whatsappFrom,
    FriendlyName: 'Callink Demo · WhatsApp inbound',
    ...form,
  });
  await recordCreated('addressConfigurations', {
    sid: created.sid,
    address: created.address,
    note: 'Criado pela Callink — o restore remove.',
  });
  ok('Address criado', `${created.sid} → ${created.auto_creation?.webhook_url}`);
}

/* ================= 3. TwiML App do WBC ================= */
section('WhatsApp Business Calling (TwiML App)');

const apps = await client.applications.list({ limit: 50 });
let app = apps.find((a) => a.friendlyName === APP_NAME);

if (app) {
  if (app.voiceUrl !== urls.voiceInbound) {
    // Este app é NOSSO (criado por esta demo): atualizar é seguro.
    app = await client.applications(app.sid).update({
      voiceUrl: urls.voiceInbound,
      voiceMethod: 'POST',
      statusCallback: urls.voiceStatus,
      statusCallbackMethod: 'POST',
    });
    ok('TwiML App sincronizado', `${app.sid} → ${app.voiceUrl}`);
  } else {
    ok('TwiML App já correto', `${app.sid} → ${app.voiceUrl}`);
  }
} else {
  app = await client.applications.create({
    friendlyName: APP_NAME,
    voiceUrl: urls.voiceInbound,
    voiceMethod: 'POST',
    statusCallback: urls.voiceStatus,
    statusCallbackMethod: 'POST',
  });
  await recordCreated('twimlApps', { sid: app.sid, friendlyName: APP_NAME, note: 'Criado pela Callink — o restore remove.' });
  ok('TwiML App criado', `${app.sid} → ${app.voiceUrl}`);
}

/* ================= 3b. Content Template do CTA de voz ================= */
section('CTA de voz (Content Template com action VOICE_CALL)');

/**
 * O cenário 2 depende de um botão que o CONSUMIDOR toca para LIGAR — action
 * `VOICE_CALL`. Não confundir com `VOICE_CALL_REQUEST`, que é permissão para o
 * negócio ligar depois.
 *
 * Os templates que já existiam nesta conta têm o action type certo, mas o texto
 * de um pedido de permissão ("Aceitar chamada", "você aceita receber a
 * chamada?"). Por isso criamos um próprio, com o título que o cliente precisa
 * ver.
 */
const CTA_NAME = 'calllink_voice_cta_ligar_agora';
const CTA_TITLE = 'Ligar agora';

const contents = await twilioFetch('https://content.twilio.com/v1/Content?PageSize=100');
let cta = (contents.contents || []).find((c) => c.friendly_name === CTA_NAME);

if (cta) {
  ok('Template do CTA já existe', `${cta.sid} · ${CTA_NAME}`);
} else {
  cta = await contentJson('https://content.twilio.com/v1/Content', {
    friendly_name: CTA_NAME,
    language: 'pt_BR',
    variables: { 1: 'cliente' },
    types: {
      'twilio/call-to-action': {
        body:
          'Oi {{1}}! Se preferir, podemos continuar por voz aqui mesmo no WhatsApp. ' +
          'Toque em Ligar agora — eu levo todo o contexto do seu atendimento.',
        actions: [
          {
            // VOICE_CALL = o CONSUMIDOR inicia a chamada ao tocar no botão.
            type: 'VOICE_CALL',
            title: CTA_TITLE, // máximo 20 caracteres, sem variáveis
          },
        ],
      },
    },
  });
  await recordCreated('contentTemplates', { sid: cta.sid, friendlyName: CTA_NAME, action: 'VOICE_CALL' });
  ok('Template do CTA criado', `${cta.sid} · action VOICE_CALL · "${CTA_TITLE}"`);
}

/* Confere o que ficou gravado, em vez de confiar no que mandamos. */
const ctaLive = await twilioFetch(`https://content.twilio.com/v1/Content/${cta.sid}`);
const ctaActions = Object.values(ctaLive.types || {}).flatMap((t) => t.actions || []);
const voiceCall = ctaActions.find((a) => a.type === 'VOICE_CALL');

if (voiceCall && voiceCall.title === CTA_TITLE && ctaActions.length === 1) {
  ok('Action confirmada pela API', `VOICE_CALL · "${voiceCall.title}" · ttl=${voiceCall.ttl_minutes || 'padrão'}`);
} else {
  fail('Action confirmada pela API', JSON.stringify(ctaActions).slice(0, 160));
}

if (SUBMIT_APPROVAL) {
  try {
    const r = await contentJson(`https://content.twilio.com/v1/Content/${cta.sid}/ApprovalRequests/whatsapp`, {
      name: CTA_NAME,
      category: 'UTILITY',
    });
    ok('Aprovação submetida à Meta', `status=${r.status || 'submitted'} — pode levar horas`);
  } catch (e) {
    warn('Não foi possível submeter para aprovação', String(e.message).slice(0, 140));
  }
} else {
  info('Aprovação não submetida. Em sessão de 24h, um template de UM botão é enviável sem aprovação —');
  info('e a jornada da Callink sempre começa com o cliente escrevendo para nós.');
  info('Para submeter mesmo assim: npm run calllink:provision -- --submit-approval');
}

/* ================= 4. Ponteiro de voz do sender ================= */
section('Ponteiro de voz do sender');

const senderSid = snapshot.sender?.sid || config.twilio.whatsappSenderSid;
const before = await sendersApi.get(senderSid);
const currentApp = before.configuration?.voice_application_sid || '';

info(`sender          : ${before.sender_id} (${before.status})`);
info(`voice app atual : ${currentApp || '(vazio)'}`);
info(`voice app alvo  : ${app.sid}`);

if (currentApp === app.sid) {
  ok('O sender já aponta para o app da Callink', app.sid);
} else {
  if (currentApp && currentApp !== app.sid) {
    warn('Substituindo o ponteiro de voz de outra demo', `${currentApp} → ${app.sid}`);
    info(`O app ${currentApp} NÃO é alterado. O restore devolve o ponteiro exatamente para ele.`);
  }

  const updated = await sendersApi.update(senderSid, {
    configuration: { voice_application_sid: app.sid },
  });

  await recordModified({
    sid: senderSid,
    type: 'WhatsAppSender',
    field: 'configuration.voice_application_sid',
    // Do snapshot: preserva o original mesmo em execuções repetidas.
    previousValue: snapshot.sender?.voiceApplicationSid ?? '',
    newValue: app.sid,
    restoreCommand: 'npm run calllink:restore -- --yes',
  });

  const applied = updated.configuration?.voice_application_sid;
  if (applied === app.sid) ok('Ponteiro de voz atualizado', applied);
  else fail('O ponteiro não ficou como esperado', `aplicado="${applied}" esperado="${app.sid}"`);
}

/* ================= Resultado ================= */
line();
console.log('Recursos registrados em CALLLINK_RESOURCES.json');
console.log(`\nAcrescente ao .env para fixar o roteamento:`);
console.log(`  CALLLINK_VOICE_CTA_CONTENT_SID=${cta.sid}`);
console.log(`  CALLLINK_TWIML_APP_SID=${app.sid}`);
console.log(`  CALLLINK_FLEX_WORKFLOW_SID=${routing.workflowSid}`);
console.log(`  CALLLINK_FLEX_QUEUE_SID=${routing.queueSid}`);
console.log(`\nVerificar : npm run calllink:preflight`);
console.log(`Desfazer  : npm run calllink:restore -- --yes\n`);

/**
 * Configuração da demo Callink.
 *
 * Regra de isolamento (a mesma da Bourbon): toda variável CALLLINK_* é lida
 * com fallback para a global equivalente, e NADA aqui escreve em `process.env`.
 * As demos Marisa, Bourbon, HCor e WhatsApp continuam lendo exatamente o que
 * sempre leram.
 *
 * Nenhum segredo é exportado por `publicConfig()`.
 */

import { createHmac } from 'node:crypto';

function required(name) {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`Variável obrigatória ausente no .env: ${name}`);
  return v.trim();
}

/** Lê CALLLINK_<x>; se vazia, cai na global; se vazia, no default. */
export function scoped(ownName, globalName, fallback = '') {
  const own = (process.env[ownName] || '').trim();
  if (own) return own;
  const shared = globalName ? (process.env[globalName] || '').trim() : '';
  if (shared) return shared;
  return fallback;
}

const optional = (name, fallback = '') => (process.env[name] || fallback).trim();

const publicBaseUrl = scoped('CALLLINK_PUBLIC_BASE_URL', 'PUBLIC_BASE_URL').replace(/\/$/, '');

export const config = {
  env: optional('NODE_ENV', 'development'),
  port: Number(scoped('CALLLINK_PORT', '', '3000')),
  publicBaseUrl,

  twilio: {
    // Credenciais de infraestrutura — compartilhadas por decisão explícita.
    accountSid: scoped('CALLLINK_TWILIO_ACCOUNT_SID', 'TWILIO_ACCOUNT_SID') || required('TWILIO_ACCOUNT_SID'),
    authToken: scoped('CALLLINK_TWILIO_AUTH_TOKEN', 'TWILIO_AUTH_TOKEN') || required('TWILIO_AUTH_TOKEN'),

    // Sender WhatsApp DEDICADO desta demo.
    whatsappFrom: optional('CALLLINK_WHATSAPP_FROM'),
    whatsappSenderSid: optional('CALLLINK_WHATSAPP_SENDER_SID'),

    conversationsServiceSid: scoped('CALLLINK_CONVERSATIONS_SERVICE_SID', 'TWILIO_CONVERSATIONS_SERVICE_SID'),

    workspaceSid: scoped('CALLLINK_FLEX_WORKSPACE_SID', 'TWILIO_FLEX_WORKSPACE_SID'),
    // Fila de fallback do workflow: reaproveita a existente, sem alterá-la.
    fallbackQueueSid: optional('TWILIO_FLEX_QUEUE_SID'),
    taskTimeout: Number(optional('FLEX_TASK_TIMEOUT', '3600')),

    // TwiML App do WhatsApp Business Calling — criado pelo provision.
    twimlAppSid: optional('CALLLINK_TWIML_APP_SID'),
  },

  content: {
    /** Template com botão URL para o convite do Web Chat (opcional). */
    webchatSid: optional('CALLLINK_WEBCHAT_CONTENT_SID'),

    /**
     * CTA de voz — action `VOICE_CALL`.
     *
     * É o CONSUMIDOR quem inicia a chamada ao tocar no botão. Este é o caminho
     * principal do cenário 2. Não confundir com `VOICE_CALL_REQUEST`.
     */
    voiceCtaSid: scoped('CALLLINK_VOICE_CTA_CONTENT_SID', 'CALLLINK_VOICE_CALL_CONTENT_SID'),

    /**
     * Pedido de permissão de chamada — action `VOICE_CALL_REQUEST`.
     *
     * É o NEGÓCIO que liga depois, com a permissão concedida. Secundário e
     * experimental nesta demo.
     */
    callPermissionSid: optional('CALLLINK_CALL_PERMISSION_CONTENT_SID'),
  },

  voice: {
    wsPath: (() => {
      const p = scoped('CALLLINK_WS_PATH', '', '/ws/calllink');
      return p.startsWith('/') ? p : `/${p}`;
    })(),
    ttsProvider: scoped('CALLLINK_TTS_PROVIDER', 'CONVERSATION_RELAY_TTS_PROVIDER', 'ElevenLabs'),
    voice: scoped('CALLLINK_VOICE', 'CONVERSATION_RELAY_VOICE'),
    language: scoped('CALLLINK_LANGUAGE', 'CONVERSATION_RELAY_LANGUAGE', 'pt-BR'),
    interruptible: 'speech',

    /**
     * Como o cliente chega à chamada de WhatsApp. Os três são caminhos REAIS e
     * distintos — a diferença entre eles é quem inicia a ligação.
     *
     *   cta        PRINCIPAL. Enviamos um Content Template com action
     *              `VOICE_CALL` e título "Ligar agora". O CONSUMIDOR toca no
     *              botão e inicia a chamada; ela entra em /voice/calllink/inbound.
     *
     *   permission SECUNDÁRIO / EXPERIMENTAL. Action `VOICE_CALL_REQUEST`: pede
     *              permissão para que o NEGÓCIO ligue depois. Não é o cenário 2.
     *
     *   icon       FALLBACK DE TESTE. Mensagem livre orientando o cliente a usar
     *              o ícone de chamada do perfil. Não satisfaz o aceite da demo.
     */
    wbcMode: (() => {
      const raw = scoped('CALLLINK_WBC_MODE', '', 'cta').toLowerCase();
      // `inbound` era o nome antigo do caminho principal, antes de separarmos
      // VOICE_CALL de VOICE_CALL_REQUEST. Continua aceito como sinônimo de cta.
      return raw === 'inbound' ? 'cta' : raw;
    })(),
  },

  ai: {
    provider: optional('LLM_PROVIDER', 'openai'),
    apiKey: scoped('CALLLINK_OPENAI_API_KEY', 'OPENAI_API_KEY'),
    model: scoped('CALLLINK_OPENAI_MODEL', 'OPENAI_MODEL', 'gpt-5.4-mini'),
    reasoningEffort: scoped('CALLLINK_OPENAI_REASONING_EFFORT', 'OPENAI_REASONING_EFFORT', 'none'),
    maxOutputTokens: Number(scoped('CALLLINK_OPENAI_MAX_OUTPUT_TOKENS', '', '300')),
    timeoutMs: Number(scoped('CALLLINK_OPENAI_TIMEOUT_MS', '', '9000')),
  },

  demo: {
    brand: 'Callink',
    scenario: 'calllink-channel-orchestration',
    prefix: 'calllink-demo',
    queueFriendlyName: 'Callink · Atendimento (Demo)',
    workflowFriendlyName: 'Callink Demo - Atendimento',
    botIdentity: 'calllink-bot',
    customerNumber: scoped('CALLLINK_DEMO_CUSTOMER_NUMBER', 'DEMO_CONFIRMATION_TO'),
    customerName: scoped('CALLLINK_DEMO_CUSTOMER_NAME', '', 'Cliente'),
  },
};

/**
 * Segredo de assinatura dos tokens de migração para o Web Chat.
 *
 * Se `CALLLINK_HANDOFF_SIGNING_SECRET` não for definido, derivamos um segredo
 * por HMAC do Auth Token — assim o Auth Token em si nunca é usado diretamente
 * como chave de assinatura de um token que trafega em URL.
 */
export const handoffSecret =
  optional('CALLLINK_HANDOFF_SIGNING_SECRET') ||
  createHmac('sha256', config.twilio.authToken).update('calllink.handoff.v1').digest('hex');

/* ------------------------------------------------------------------ */
/* Rotas — tudo sob namespace /calllink                                */
/* ------------------------------------------------------------------ */

export const paths = {
  // WhatsApp
  whatsappInbound: '/webhooks/calllink/whatsapp',
  // Web Chat (Conversations)
  webConversation: '/webhooks/calllink/web-conversation',
  // Voz
  voiceInbound: '/voice/calllink/inbound',
  voiceHandoff: '/voice/calllink/handoff',
  voiceStatus: '/voice/calllink/status',
  // Interfaces
  controlCenter: '/calllink',
  webChat: '/calllink/chat',
  // WebSocket do ConversationRelay
  ws: config.voice.wsPath,
};

const url = (p) => (config.publicBaseUrl ? `${config.publicBaseUrl}${p}` : null);

export const urls = {
  get whatsappInbound() {
    return url(paths.whatsappInbound);
  },
  get webConversation() {
    return url(paths.webConversation);
  },
  get voiceInbound() {
    return url(paths.voiceInbound);
  },
  get voiceHandoff() {
    return url(paths.voiceHandoff);
  },
  get voiceStatus() {
    return url(paths.voiceStatus);
  },
  get webChat() {
    return url(paths.webChat);
  },
  get ws() {
    if (!config.publicBaseUrl) return null;
    if (config.publicBaseUrl.startsWith('https://')) return `wss://${config.publicBaseUrl.slice(8)}${paths.ws}`;
    if (config.publicBaseUrl.startsWith('http://')) return `ws://${config.publicBaseUrl.slice(7)}${paths.ws}`;
    return null;
  },
};

/* ------------------------------------------------------------------ */
/* Validação — reporta, não lança                                      */
/* ------------------------------------------------------------------ */

const TTS_PROVIDERS = ['Google', 'Amazon', 'ElevenLabs', 'Deepgram', 'Inworld', 'Rime'];

/** Recursos que esta demo NUNCA pode assumir — pertencem a outras demos. */
const FOREIGN = {
  marisaWhatsApp: 'whatsapp:+554138910482',
  marisaWsPath: '/ws/conversation-relay',
  marisaWhatsAppWebhookPath: '/webhooks/whatsapp',
};

/**
 * Confere a configuração. Cada problema vira uma frase acionável — o preflight
 * nunca marca ✔ por inferência.
 */
export function validateConfig() {
  const issues = [];
  const warnings = [];

  if (!config.publicBaseUrl) issues.push('PUBLIC_BASE_URL / CALLLINK_PUBLIC_BASE_URL não definido.');
  else if (!urls.ws) issues.push(`PUBLIC_BASE_URL "${config.publicBaseUrl}" não é http(s)://.`);
  else if (!urls.ws.startsWith('wss://')) {
    issues.push('O ConversationRelay exige wss:// — PUBLIC_BASE_URL precisa ser https://.');
  }

  if (!config.twilio.whatsappFrom) issues.push('CALLLINK_WHATSAPP_FROM não definido.');
  if (!config.twilio.whatsappSenderSid) {
    warnings.push('CALLLINK_WHATSAPP_SENDER_SID vazio — o preflight não conseguirá conferir o sender pelo SID.');
  }
  if (!config.twilio.conversationsServiceSid) {
    issues.push('Conversations Service não definido (CALLLINK_CONVERSATIONS_SERVICE_SID / TWILIO_CONVERSATIONS_SERVICE_SID).');
  }
  if (!config.twilio.workspaceSid) issues.push('Flex Workspace não definido.');

  if (!TTS_PROVIDERS.includes(config.voice.ttsProvider)) {
    issues.push(`TTS provider "${config.voice.ttsProvider}" não é suportado pelo ConversationRelay (${TTS_PROVIDERS.join(', ')}).`);
  }
  if (!config.voice.voice) {
    warnings.push('Voz do ConversationRelay vazia — o provider usará a voz padrão.');
  }
  if (!['cta', 'permission', 'icon'].includes(config.voice.wbcMode)) {
    issues.push(`CALLLINK_WBC_MODE "${config.voice.wbcMode}" inválido — use "cta", "permission" ou "icon".`);
  }
  if (config.voice.wbcMode === 'cta' && !config.content.voiceCtaSid) {
    issues.push(
      'CALLLINK_VOICE_CTA_CONTENT_SID vazio — o cenário 2 precisa de um Content Template com action ' +
        'VOICE_CALL. Rode: npm run calllink:provision'
    );
  }
  if (config.voice.wbcMode === 'permission' && !config.content.callPermissionSid) {
    issues.push('CALLLINK_CALL_PERMISSION_CONTENT_SID vazio — o modo permission precisa de um template VOICE_CALL_REQUEST.');
  }
  if (config.voice.wbcMode === 'icon') {
    warnings.push(
      'CALLLINK_WBC_MODE=icon é caminho de TESTE: depende do ícone de chamada do perfil e não satisfaz ' +
        'o aceite do cenário 2. Use "cta" na apresentação.'
    );
  }

  if (!config.ai.apiKey) issues.push('OPENAI_API_KEY / CALLLINK_OPENAI_API_KEY não definido.');

  if (!config.demo.customerNumber) {
    warnings.push('CALLLINK_DEMO_CUSTOMER_NUMBER vazio — nenhum telefone será reconhecido como o cliente da demo.');
  }

  /* ---- Guardas de isolamento: a Callink não pode assumir recurso alheio ---- */
  if (config.twilio.whatsappFrom === FOREIGN.marisaWhatsApp) {
    issues.push(
      `CALLLINK_WHATSAPP_FROM é ${FOREIGN.marisaWhatsApp}, o sender da demo Marisa. ` +
        'Repontar o Conversations Address dele quebraria aquela demo — use um sender dedicado.'
    );
  }
  if (paths.ws === FOREIGN.marisaWsPath) {
    issues.push(`CALLLINK_WS_PATH não pode ser ${FOREIGN.marisaWsPath} — é o WebSocket da Marisa.`);
  }
  if (paths.whatsappInbound === FOREIGN.marisaWhatsAppWebhookPath) {
    issues.push(`O webhook de WhatsApp não pode ser ${FOREIGN.marisaWhatsAppWebhookPath} — é o da Marisa.`);
  }
  if (String(config.port) === (process.env.PORT || '').trim()) {
    warnings.push(
      `CALLLINK_PORT=${config.port} é a mesma PORT das outras demos — só uma pode estar no ar por vez ` +
        '(o túnel ngrok é único e aponta para esta porta).'
    );
  }

  return { ok: issues.length === 0, issues, warnings };
}

/** Config sem segredos, servida ao Control Center, ao Web Chat e ao Flex. */
export function publicConfig() {
  return {
    brand: config.demo.brand,
    scenario: config.demo.scenario,
    accountSid: config.twilio.accountSid,
    workspaceSid: config.twilio.workspaceSid,
    publicBaseUrl: config.publicBaseUrl,
    // Número do negócio: aparece no roteiro da demo, não é segredo.
    whatsappFrom: config.twilio.whatsappFrom,
    ttsProvider: config.voice.ttsProvider,
    language: config.voice.language,
    voiceConfigured: Boolean(config.voice.voice),
    wbcMode: config.voice.wbcMode,
    aiProvider: config.ai.provider,
    aiModel: config.ai.model,
    // O telefone do cliente NUNCA vai completo para o frontend.
    demoCustomerConfigured: Boolean(config.demo.customerNumber),
    demoCustomerName: config.demo.customerName,
  };
}

export { TTS_PROVIDERS, FOREIGN };

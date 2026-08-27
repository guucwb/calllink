/**
 * Cliente Twilio + helpers de baixo nível.
 *
 * SDK oficial para o que ele cobre; `fetch` autenticado para as APIs que o SDK
 * não expõe convenientemente (Flex Interactions, Messaging v2 Senders,
 * Conversations Address Configurations, Content).
 */

import Twilio from 'twilio';
import { config } from './config.js';

export const client = Twilio(config.twilio.accountSid, config.twilio.authToken);

const basicAuth =
  'Basic ' + Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString('base64');

export const TR = `https://taskrouter.twilio.com/v1/Workspaces/${config.twilio.workspaceSid}`;
export const CONV = 'https://conversations.twilio.com/v1';
export const FLEX = 'https://flex-api.twilio.com/v1';
export const MSG = 'https://messaging.twilio.com/v2';
export const CONTENT = 'https://content.twilio.com/v1';

/**
 * Chamada REST autenticada (form-encoded).
 *
 * Parâmetros de lista da Twilio vão como chaves REPETIDAS, cada uma com um
 * objeto JSON — e não como um único array JSON (senão: erro 45008).
 */
export async function twilioFetch(url, { method = 'GET', form, timeoutMs = 15000 } = {}) {
  const init = {
    method,
    headers: { Authorization: basicAuth },
    signal: AbortSignal.timeout(timeoutMs),
  };

  if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        v.forEach((item) => body.append(k, typeof item === 'object' ? JSON.stringify(item) : String(item)));
      } else {
        body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
    init.body = body;
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const err = new Error(
      `Twilio ${method} ${url.replace(/https:\/\/[^/]+/, '')} → ${res.status}: ${json.message || text.slice(0, 240)}`
    );
    err.status = res.status;
    err.twilioCode = json.code;
    err.details = json;
    throw err;
  }
  return json;
}

/* ------------------------------------------------------------------ */
/* Conversations                                                       */
/* ------------------------------------------------------------------ */

/** Serviço de Conversations desta demo (o mesmo que o Flex enxerga). */
export const conversationsService = () =>
  client.conversations.v1.services(config.twilio.conversationsServiceSid);

const svcBase = () => `${CONV}/Services/${config.twilio.conversationsServiceSid}`;

export const conversationsApi = {
  listAddresses: () => twilioFetch(`${CONV}/Configuration/Addresses?PageSize=50`),
  getAddress: (sid) => twilioFetch(`${CONV}/Configuration/Addresses/${sid}`),
  createAddress: (form) => twilioFetch(`${CONV}/Configuration/Addresses`, { method: 'POST', form }),
  updateAddress: (sid, form) => twilioFetch(`${CONV}/Configuration/Addresses/${sid}`, { method: 'POST', form }),
  deleteAddress: (sid) => twilioFetch(`${CONV}/Configuration/Addresses/${sid}`, { method: 'DELETE' }),

  /**
   * Webhook com escopo de UMA conversa. É criado por nós, some com a conversa
   * e não altera nenhuma configuração global da conta.
   */
  addConversationWebhook: (conversationSid, { url, filters, method = 'POST' }) =>
    twilioFetch(`${svcBase()}/Conversations/${conversationSid}/Webhooks`, {
      method: 'POST',
      form: {
        Target: 'webhook',
        'Configuration.Url': url,
        'Configuration.Method': method,
        'Configuration.Filters': filters,
      },
    }),
};

/* ------------------------------------------------------------------ */
/* Flex Interactions                                                   */
/* ------------------------------------------------------------------ */

/** Cria uma Interaction real (canal + task no TaskRouter). */
export async function createInteraction({ channel, routing }) {
  return twilioFetch(`${FLEX}/Interactions`, { method: 'POST', form: { Channel: channel, Routing: routing } });
}

export const getInteraction = (sid) => twilioFetch(`${FLEX}/Interactions/${sid}`);
export const listInteractionChannels = (sid) => twilioFetch(`${FLEX}/Interactions/${sid}/Channels`);
export const closeInteractionChannel = (interactionSid, channelSid) =>
  twilioFetch(`${FLEX}/Interactions/${interactionSid}/Channels/${channelSid}`, {
    method: 'POST',
    form: { Status: 'closed' },
  });

/* ------------------------------------------------------------------ */
/* Messaging v2 — WhatsApp Senders (WhatsApp Business Calling)         */
/* ------------------------------------------------------------------ */

export const sendersApi = {
  list: () => twilioFetch(`${MSG}/Channels/Senders?Channel=whatsapp&PageSize=50`),
  get: (sid) => twilioFetch(`${MSG}/Channels/Senders/${sid}`),
  /**
   * Atualiza a configuração do sender.
   *
   * Usado apenas para trocar o `voice_application_sid` — o ponteiro do
   * WhatsApp Business Calling. Qualquer alteração aqui é snapshotada antes e
   * revertida por `calllink:restore`.
   */
  update: (sid, body) =>
    fetch(`${MSG}/Channels/Senders/${sid}`, {
      method: 'POST',
      headers: { Authorization: basicAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    }).then(async (r) => {
      const t = await r.text();
      let j;
      try {
        j = t ? JSON.parse(t) : {};
      } catch {
        j = { raw: t };
      }
      if (!r.ok) {
        const err = new Error(`Twilio POST /Channels/Senders/${sid} → ${r.status}: ${j.message || t.slice(0, 240)}`);
        err.status = r.status;
        err.twilioCode = j.code;
        err.details = j;
        throw err;
      }
      return j;
    }),
};

/* ------------------------------------------------------------------ */
/* Content API                                                         */
/* ------------------------------------------------------------------ */

export const contentApi = {
  get: (sid) => twilioFetch(`${CONTENT}/Content/${sid}`),
  approval: (sid) => twilioFetch(`${CONTENT}/Content/${sid}/ApprovalRequests`),
};

export { basicAuth };

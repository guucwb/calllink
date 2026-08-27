/**
 * Autenticação do handshake WebSocket do ConversationRelay.
 *
 * O ConversationRelay não assina o upgrade do WebSocket. Como a URL wss:// só
 * trafega dentro do TwiML — que sai daqui direto para a Twilio via HTTPS —
 * embutimos um token HMAC de curta validade e o validamos no upgrade.
 *
 * O segredo é o Auth Token e NUNCA sai do servidor: o que viaja é só o digest.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

const TOKEN_TTL_MS = 10 * 60 * 1000;

export function signWsToken(callSid, issuedAt = Date.now()) {
  const payload = `${callSid}.${issuedAt}`;
  const sig = createHmac('sha256', config.twilio.authToken).update(payload).digest('hex').slice(0, 32);
  return { t: String(issuedAt), s: sig };
}

export function verifyWsToken({ c: callSid, t, s } = {}) {
  if (!callSid || !t || !s) return { valid: false, reason: 'parâmetros ausentes' };

  const issuedAt = Number(t);
  if (!Number.isFinite(issuedAt)) return { valid: false, reason: 'timestamp inválido' };
  if (Date.now() - issuedAt > TOKEN_TTL_MS) return { valid: false, reason: 'token expirado' };

  const expected = Buffer.from(signWsToken(callSid, issuedAt).s);
  const got = Buffer.from(String(s));
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return { valid: false, reason: 'assinatura inválida' };
  }

  return { valid: true, callSid };
}

export { TOKEN_TTL_MS };

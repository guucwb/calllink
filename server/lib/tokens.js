/**
 * Token assinado da migração WhatsApp → Web Chat.
 *
 * Requisitos que este módulo cumpre:
 *   - nenhuma PII na query string: o token carrega sessionId + nonce + validade,
 *     nada de telefone, nome ou resumo
 *   - assinado com HMAC-SHA256 e verificado em tempo constante
 *   - curta duração, com expiração conferida na verificação
 *   - o segredo nunca sai do servidor
 *
 * Formato: base64url(`sessionId.nonce.expiresAt`) + '.' + assinatura.
 * O payload é legível — e pode ser: sessionId e nonce são opacos. O que a
 * assinatura garante é que ninguém consegue FORJAR um par válido.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { handoffSecret } from './config.js';

const b64u = {
  encode: (s) => Buffer.from(s, 'utf8').toString('base64url'),
  decode: (s) => Buffer.from(String(s), 'base64url').toString('utf8'),
};

function sign(payload) {
  return createHmac('sha256', handoffSecret).update(payload).digest('base64url');
}

/**
 * @param {{sessionId:string, nonce:string, expiresAt:number}} data
 * @returns {string} token opaco para a URL
 */
export function issueHandoffToken({ sessionId, nonce, expiresAt }) {
  const payload = `${sessionId}.${nonce}.${expiresAt}`;
  return `${b64u.encode(payload)}.${sign(payload)}`;
}

/**
 * Verifica assinatura e validade. Não consulta a sessão — quem faz o vínculo
 * é `sessions.resolveWebToken`, que confere o nonce contra o emitido.
 *
 * @returns {{valid:boolean, reason?:string, sessionId?:string, nonce?:string}}
 */
export function verifyHandoffToken(token) {
  if (!token || typeof token !== 'string') return { valid: false, reason: 'token ausente' };

  const dot = token.lastIndexOf('.');
  if (dot < 1) return { valid: false, reason: 'formato inválido' };

  const encoded = token.slice(0, dot);
  const signature = token.slice(dot + 1);

  let payload;
  try {
    payload = b64u.decode(encoded);
  } catch {
    return { valid: false, reason: 'payload não decodifica' };
  }

  const expected = Buffer.from(sign(payload));
  const got = Buffer.from(signature);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) {
    return { valid: false, reason: 'assinatura inválida' };
  }

  const [sessionId, nonce, expiresAt] = payload.split('.');
  if (!sessionId || !nonce || !expiresAt) return { valid: false, reason: 'payload incompleto' };

  const exp = Number(expiresAt);
  if (!Number.isFinite(exp)) return { valid: false, reason: 'validade inválida' };
  if (Date.now() > exp) return { valid: false, reason: 'token expirado' };

  return { valid: true, sessionId, nonce, expiresAt: exp };
}

/**
 * Normalização, comparação e mascaramento de telefones.
 *
 * O mesmo número aparece em formatos diferentes conforme a origem: `.env`,
 * binding da Conversations API, `From` do webhook de voz, `whatsapp:` com e sem
 * prefixo. Comparação literal produz falso negativo — tudo passa por aqui.
 *
 * Fora deste módulo e da memória do processo, telefone só circula MASCARADO.
 */

/** Só os dígitos, sem prefixo de canal. Matéria-prima das demais funções. */
export function canonical(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/whatsapp:/gi, '').replace(/\D/g, '');
  return digits || null;
}

/* ------------------------------------------------------------------ */
/* Identidade telefônica                                               */
/*                                                                     */
/* O caso real que motivou este bloco: o WhatsApp entregou o número da  */
/* demo na forma legada de 8 dígitos enquanto o .env tinha a forma de 9,*/
/* e o cliente deixou de ser reconhecido.                              */
/*                                                                     */
/*   .env         +55 41 99876-5432   →  55 41 998765432  (13 dígitos)  */
/*   WhatsApp     +55 41 9876-5432    →  55 41 98765432   (12 dígitos)  */
/*                                                                     */
/* A mesma linha móvel, duas representações. A regra abaixo é ESTREITA  */
/* de propósito: só o nono dígito móvel brasileiro é tolerado. Nada de  */
/* comparar "os últimos N dígitos" — isso é permissivo demais para uma  */
/* função de identidade e casaria linhas de DDDs diferentes.           */
/* ------------------------------------------------------------------ */

/** Comprimento mínimo para tratarmos uma entrada como telefone. */
const MIN_DIGITS = 8;

/**
 * Decompõe um telefone e devolve sua IDENTIDADE canônica.
 *
 * Para móvel brasileiro, as duas representações produzem a MESMA `key`,
 * sempre na forma com nono dígito. Para todo o resto, a key é o número
 * normalizado e a comparação continua estrita.
 *
 * @returns {{
 *   valid: boolean, digits: string|null, key: string|null,
 *   countryCode: string|null, ddd: string|null, subscriber: string|null,
 *   isBR: boolean, isBRMobile: boolean, reason?: string
 * }}
 */
export function phoneIdentity(raw) {
  const invalid = (reason) => ({
    valid: false,
    digits: null,
    key: null,
    countryCode: null,
    ddd: null,
    subscriber: null,
    isBR: false,
    isBRMobile: false,
    reason,
  });

  const digits = canonical(raw);
  if (!digits) return invalid('sem dígitos');
  if (digits.length < MIN_DIGITS) return invalid(`curto demais (${digits.length} dígitos)`);

  const base = {
    valid: true,
    digits,
    countryCode: null,
    ddd: null,
    subscriber: null,
    isBR: false,
    isBRMobile: false,
  };

  /* ---------- Não-BR: comparação estrita ---------- */
  if (!digits.startsWith('55') || (digits.length !== 12 && digits.length !== 13)) {
    return { ...base, key: digits };
  }

  const ddd = digits.slice(2, 4);
  const subscriber = digits.slice(4);

  /* DDDs brasileiros vão de 11 a 99. Fora disso, tratamos como estrito —
   * pode ser outro país cujo número apenas começa com 55. */
  if (!/^[1-9][1-9]$/.test(ddd)) return { ...base, key: digits };

  const br = { ...base, countryCode: '55', ddd, subscriber, isBR: true };

  /* ---------- 13 dígitos: 55 + DDD + 9 dígitos ---------- */
  if (subscriber.length === 9) {
    // Móvel só é móvel quando o nono dígito é o "9" da frente.
    if (subscriber.startsWith('9')) {
      return { ...br, isBRMobile: true, key: digits };
    }
    // 9 dígitos sem o "9" inicial não é formato válido de móvel BR: estrito.
    return { ...br, key: digits };
  }

  /* ---------- 12 dígitos: 55 + DDD + 8 dígitos ---------- */
  // Móvel legado começa em 6-9. Fixo começa em 2-5 e NUNCA ganhou nono dígito,
  // então promovê-lo criaria uma equivalência falsa com um móvel de verdade.
  if (/^[6-9]/.test(subscriber)) {
    return { ...br, isBRMobile: true, key: `55${ddd}9${subscriber}` };
  }

  return { ...br, key: digits };
}

/**
 * Chave de identidade — é ela que indexa sessões e compara telefones.
 * Uma única definição de "mesma linha", reusada em todo lugar.
 */
export function identityKey(raw) {
  return phoneIdentity(raw).key;
}

/** Forma E.164 (`+55...`), sem o prefixo de canal. */
export function normalizePhone(raw) {
  const digits = canonical(raw);
  return digits ? `+${digits}` : null;
}

/** Forma canônica de endereço WhatsApp: `whatsapp:+E164`. Nunca duplica prefixo. */
export function normalizeWhatsApp(raw) {
  const digits = canonical(raw);
  return digits ? `whatsapp:+${digits}` : null;
}

/**
 * Mesma linha telefônica?
 *
 * Ignora formatação, prefixo de canal e pontuação, e tolera EXCLUSIVAMENTE a
 * variação do nono dígito móvel brasileiro. Falha fechada: entrada inválida
 * nunca casa com nada, nem com outra entrada inválida.
 */
export function samePhone(a, b) {
  const ka = identityKey(a);
  const kb = identityKey(b);
  return Boolean(ka && kb && ka === kb);
}

/** Mascara para log, UI, evento e atributo de task. */
export function maskPhone(raw) {
  if (!raw) return '—';
  const e164 = normalizePhone(raw);
  if (!e164) return '—';
  if (e164.length <= 9) return `${e164.slice(0, 3)}****`;
  return `${e164.slice(0, 5)}****${e164.slice(-4)}`;
}

/** Formato legível brasileiro, já mascarado — usado no Control Center. */
export function formatMaskedBR(raw) {
  const e164 = normalizePhone(raw);
  if (!e164) return '—';
  const d = e164.slice(1);
  if (d.length === 13 && d.startsWith('55')) {
    return `+55 (${d.slice(2, 4)}) ****-${d.slice(-4)}`;
  }
  return maskPhone(raw);
}

/** Extrai o par address/proxy de um Participant da Conversations API. */
export function participantBinding(participant) {
  const b = participant?.messagingBinding || participant?.messaging_binding;
  if (!b) return null;
  const address = normalizeWhatsApp(b.address);
  if (!address) return null;
  return {
    address,
    proxyAddress: normalizeWhatsApp(b.proxy_address ?? b.proxyAddress ?? null),
  };
}

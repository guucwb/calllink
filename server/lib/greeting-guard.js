/**
 * Guarda de saudação, por chamada.
 *
 * Existe por causa de um bug real em outra demo desta conta: a pessoa ouviu a
 * saudação duas vezes, porque havia dois emissores (o `welcomeGreeting` do
 * TwiML e o backend no `setup`). Aqui a regra é explícita e testável.
 *
 * A guarda é no plano da CHAMADA, não do texto: mesmo que o `setup` chegue duas
 * vezes (reconexão do Relay), só a primeira cumprimenta. Deliberadamente não
 * comparamos strings — comparar texto mascararia uma segunda fonte de saudação
 * em vez de expô-la. Toda tentativa é registrada, inclusive as negadas, para
 * que "quantas saudações esta chamada produziu, e vindas de onde" tenha
 * resposta objetiva.
 */

/** callSid → { setupCount, greetings: [{source, sequence, allowed, at}] } */
const byCall = new Map();

function bucket(callSid) {
  let b = byCall.get(callSid);
  if (!b) {
    b = { setupCount: 0, greetings: [] };
    byCall.set(callSid, b);
  }
  return b;
}

/** Registra mais um `setup` recebido. @returns {number} total */
export function noteSetup(callSid) {
  const b = bucket(callSid);
  b.setupCount += 1;
  return b.setupCount;
}

/**
 * Reivindica o direito de cumprimentar.
 * @returns {{allowed: boolean, sequence: number}} `allowed` só na primeira vez
 */
export function claimGreeting(callSid, source) {
  const b = bucket(callSid);
  const sequence = b.greetings.length + 1;
  const allowed = sequence === 1;
  b.greetings.push({ source, sequence, allowed, at: new Date().toISOString() });
  return { allowed, sequence };
}

/** Diagnóstico da chamada — alimenta /api/calllink/diagnostics/:callSid. */
export function diagnosticsOf(callSid) {
  const b = byCall.get(callSid);
  if (!b) return null;
  return {
    setupCount: b.setupCount,
    greetingCount: b.greetings.length,
    greetingsEmitted: b.greetings.filter((g) => g.allowed).length,
    greetings: b.greetings,
  };
}

export function clearGuards() {
  const n = byCall.size;
  byCall.clear();
  return n;
}

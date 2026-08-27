/**
 * Leitura dos attributes da Task.
 *
 * Separado do componente porque é a única parte com regra de verdade — e a
 * única que precisa ser testável sem React nem Flex.
 *
 * Princípio: nenhum dado inventado. O que não vier na task simplesmente não é
 * exibido; o painel encolhe em vez de mostrar placeholder falso.
 */

import { DEMO_MARKER, JOURNEY_LABELS, INTENT_LABELS } from './config';

/**
 * Normaliza `task.attributes`.
 *
 * O Flex entrega objeto, mas a TaskRouter API entrega string JSON e alguns
 * pontos de extensão repassam o valor cru. Aceitar os dois custa três linhas e
 * elimina uma classe inteira de falha silenciosa.
 */
export function parseAttributes(attributes: unknown): Record<string, unknown> {
  // Objeto simples é o único formato aceito no fim — array não é attributes.
  const objeto = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

  if (!attributes) return {};

  if (typeof attributes === 'string') {
    try {
      // A mesma validação vale para o resultado do parse: "[]" vira array.
      return objeto(JSON.parse(attributes));
    } catch {
      return {};
    }
  }

  return objeto(attributes);
}

export interface CalllinkContext {
  customerName: string | null;
  phoneMasked: string | null;
  journey: string | null;
  reason: string | null;
  summary: string | null;
  sessionId: string | null;
  originChannel: string | null;
  currentChannel: string | null;
}

/** Só tasks desta demo. Qualquer outra passa batido. */
export function isCalllinkTask(attributes: unknown): boolean {
  return parseAttributes(attributes).demo === DEMO_MARKER;
}

const texto = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length ? t : null;
};

/**
 * Mascara o telefone para exibição: `+55 41 ****-5432`.
 *
 * O telefone completo chega nos attributes porque o Flex precisa dele para
 * casar o contato — mas a TELA fica visível para a plateia numa demonstração,
 * então aqui ele nunca aparece por extenso.
 */
export function maskPhone(raw: unknown): string | null {
  const s = texto(raw);
  if (!s) return null;

  const digits = s.replace(/\D/g, '');
  if (digits.length < 8) return null;

  const ultimos = digits.slice(-4);

  // Brasileiro: mostra país e DDD, esconde o miolo.
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    return `+55 ${digits.slice(2, 4)} ****-${ultimos}`;
  }
  return `+${digits.slice(0, digits.length - 8)} ****-${ultimos}`;
}

/** Rótulo da jornada: prefere o que a task já traz pronto. */
export function journeyLabel(a: Record<string, unknown>): string | null {
  return texto(a.journeyLabel) || JOURNEY_LABELS[String(a.journey || '')] || texto(a.journey);
}

/** Motivo legível: prefere o rótulo pronto, cai no mapa, depois no bruto. */
export function reasonLabel(a: Record<string, unknown>): string | null {
  return (
    texto(a.intentLabel) ||
    texto(a.reason) ||
    INTENT_LABELS[String(a.intent || '')] ||
    texto(a.intent)
  );
}

/**
 * Extrai o contexto exibível dos attributes.
 *
 * FONTE ÚNICA: tanto o TaskListItem quanto o painel do TaskCanvas chamam esta
 * função. Foi a divergência entre dois caminhos de leitura que produziu o bug
 * em que a lista mostrava a jornada e o painel dizia "sem contexto".
 *
 * Nunca lança: attributes malformados devolvem campos nulos.
 */
export function extractCalllinkContext(attributes: unknown): CalllinkContext {
  const a = parseAttributes(attributes);
  const perfil = (a.customers || {}) as Record<string, unknown>;

  return {
    customerName: texto(a.customerName) || texto(a.name) || texto(perfil.name),
    phoneMasked: maskPhone(a.customerPhone ?? a.from ?? perfil.phone),
    journey: journeyLabel(a),
    reason: reasonLabel(a),
    summary: texto(a.summary),
    sessionId: texto(a.calllinkSessionId),
    originChannel: texto(a.originChannel),
    currentChannel: texto(a.currentChannel),
  };
}

/**
 * O painel tem o que mostrar?
 *
 * Regra: basta UM campo útil. O aviso de "sem contexto" é reservado para o caso
 * em que realmente não há nada da Callink para exibir — nunca para campo
 * parcial. Um painel meio preenchido é infinitamente mais útil, para o agente e
 * para a plateia, do que um aviso de ausência.
 */
export function hasUsableContext(ctx: CalllinkContext): boolean {
  return Boolean(ctx.customerName || ctx.phoneMasked || ctx.journey || ctx.reason || ctx.summary);
}

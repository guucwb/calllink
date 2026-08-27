/**
 * Configuração do plugin.
 *
 * ATENÇÃO: este arquivo vai para o bundle do frontend, que é público.
 * NUNCA coloque aqui Auth Token, API Key, chave da OpenAI, telefone completo
 * ou qualquer segredo. Só é permitido: rótulos, flags e mapeamentos.
 *
 * Este plugin não faz NENHUMA chamada de rede: tudo que ele mostra já chega
 * nos attributes da Task.
 */

/**
 * Marcador que identifica uma task desta demo.
 *
 * Confirmado nos attributes da task real do cenário 1:
 * `attributes.demo === 'calllink'`. Qualquer task sem isso — Marisa, Bourbon,
 * HCor, DPSP — segue exatamente como antes.
 * (O fixture com os attributes reais está em tests/flex-context.test.js.)
 */
export const DEMO_MARKER = 'calllink';

export const BRAND = {
  accent: '#4c8dff',
  accentSoft: 'rgba(76, 141, 255, 0.12)',
  line: '#e1e5ea',
  ink: '#121c2d',
  muted: '#606b7a',
  dim: '#8894a4',
};

/**
 * Rótulos de jornada, por `attributes.journey`.
 *
 * A task já traz `journeyLabel` pronto ("WhatsApp → Web"); este mapa é o
 * fallback para quando ele não vier, e é o que garante o requisito de o
 * cenário 2 funcionar sem mudança de código.
 */
export const JOURNEY_LABELS: Record<string, string> = {
  whatsapp_web_flex: 'WhatsApp → Web',
  whatsapp_whatsapp_voice_flex: 'WhatsApp → Voz',
  whatsapp_voice_flex: 'WhatsApp → Voz',
  web_flex: 'Web',
  voice_flex: 'Voz',
};

/** Rótulos de intenção, por `attributes.intent`. */
export const INTENT_LABELS: Record<string, string> = {
  billing_question: 'Cobrança na fatura',
  technical_support: 'Suporte técnico',
  plan_change: 'Mudança de plano',
  cancellation: 'Cancelamento',
  general_inquiry: 'Atendimento geral',
};

export const FEATURES = {
  /** Aba de contexto dentro do TaskCanvas nativo (depois de aceitar). */
  contextTab: true,
  /** Linha compacta no item da lista de tasks (antes de aceitar). */
  taskListPreview: true,
};

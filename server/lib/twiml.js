/**
 * Construção de TwiML — SEMPRE pelo SDK oficial, nunca por concatenação de XML.
 *
 * O ponto crítico do cenário 2 mora aqui: `<Connect action>`. É ele que faz a
 * MESMA chamada continuar quando o ConversationRelay encerra. Nenhuma ligação
 * nova é originada para o cliente em momento algum.
 */

import Twilio from 'twilio';
import { config, urls } from './config.js';
import { signWsToken } from './wsauth.js';

const { VoiceResponse } = Twilio.twiml;

/** URL wss:// com token HMAC de curta validade. */
export function buildWsUrl(callSid) {
  const base = urls.ws;
  if (!base) return null;
  const { t, s } = signWsToken(callSid);
  return `${base}?${new URLSearchParams({ c: callSid, t, s }).toString()}`;
}

/**
 * Entrada: conecta a chamada ao ConversationRelay.
 *
 * SAUDAÇÃO — LEIA ANTES DE MEXER.
 *
 * Este TwiML NÃO pode conter `welcomeGreeting`. A saudação é emitida pelo
 * backend no evento `setup` do WebSocket, porque só ele conhece a
 * CalllinkSession e o que o cliente já disse no WhatsApp.
 *
 * `welcomeGreeting` não é condicional: o ConversationRelay SEMPRE o fala ao
 * abrir a sessão. Ter os dois significa a pessoa ouvir a mesma frase duas
 * vezes — foi exatamente o que aconteceu em outra demo desta conta. Existe UM
 * emissor de saudação nesta arquitetura, e ele é `agent.greeting()`, chamado
 * pelo relay.
 */
export function buildInboundTwiml({ callSid, sessionId = null }) {
  const response = new VoiceResponse();

  const connect = response.connect({ action: urls.voiceHandoff, method: 'POST' });

  const attributes = {
    url: buildWsUrl(callSid),
    language: config.voice.language,
    transcriptionLanguage: config.voice.language,
    ttsProvider: config.voice.ttsProvider,
    // Interrupção habilitada: a pessoa pode cortar a fala do TTS a qualquer
    // momento. O turno em voo é abortado no relay.
    interruptible: config.voice.interruptible,
    dtmfDetection: true,
  };
  if (config.voice.voice) attributes.voice = config.voice.voice;

  const relay = connect.conversationRelay(attributes);
  relay.parameter({ name: 'scenario', value: config.demo.scenario });
  relay.parameter({ name: 'callSid', value: callSid || '' });
  // A sessão vai como parâmetro: o `setup` já chega sabendo qual jornada é
  // esta, sem depender de resolver o telefone de novo.
  if (sessionId) relay.parameter({ name: 'calllinkSessionId', value: sessionId });

  return response.toString();
}

/**
 * Handoff de voz: enfileira a MESMA chamada no workflow da Callink.
 *
 * `<Enqueue workflowSid>` + `<Task>` é o padrão oficial do Flex Voice — cria a
 * task já associada à chamada em andamento e mantém o cliente em espera até o
 * agente aceitar. É o que garante áudio bidirecional depois do accept, sem
 * originar chamada nova.
 */
export function buildEnqueueTwiml({ workflowSid, taskAttributes, priority = 10, timeout = 3600 }) {
  const response = new VoiceResponse();
  const enqueue = response.enqueue({ workflowSid });
  enqueue.task({ priority, timeout }, JSON.stringify(taskAttributes));
  return response.toString();
}

/**
 * Último recurso: fala com a pessoa em vez de deixar a linha muda.
 * Nenhuma falha desta demo termina em silêncio.
 */
export function buildApologyTwiml(message) {
  const response = new VoiceResponse();
  response.say(
    { language: config.voice.language },
    message ||
      'Desculpe, estamos com uma instabilidade no atendimento neste momento. Por favor, tente novamente em instantes.'
  );
  response.hangup();
  return response.toString();
}

/** Encerramento educado — usado quando o Relay termina sem handoff. */
export function buildGoodbyeTwiml(message) {
  const response = new VoiceResponse();
  if (message) response.say({ language: config.voice.language }, message);
  response.hangup();
  return response.toString();
}

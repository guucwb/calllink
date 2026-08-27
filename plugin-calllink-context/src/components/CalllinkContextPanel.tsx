/**
 * Painel de contexto da jornada Callink.
 *
 * O que ele prova para a plateia: o agente recebeu, ANTES de falar qualquer
 * coisa, tudo que o cliente já tinha dito em outro canal. O cliente não vai
 * repetir o problema.
 *
 * Tudo vem dos attributes da Task. O plugin não faz chamada de rede, não tem
 * estado próprio e não guarda nada.
 */

import React from 'react';
import * as Flex from '@twilio/flex-ui';

import { extractCalllinkContext, hasUsableContext } from '../context';
import { BRAND } from '../config';

/**
 * Resolve a task que o painel deve exibir.
 *
 * Por que não basta a prop: componentes adicionados por
 * `TaskListItem.Content.add` recebem `task` nas props, mas os filhos de um
 * `<Flex.Tab>` dentro de `TaskCanvasTabs.Content` NÃO recebem — foi exatamente
 * essa diferença que fez a lista mostrar a jornada enquanto o painel dizia "sem
 * contexto".
 *
 * O selector oficial do Flex é a fonte confiável; a prop continua sendo o
 * atalho quando ela chega. Mesmo padrão já usado no plugin da Bourbon nesta
 * conta.
 */
function useActiveTask(propTask?: Flex.ITask): Flex.ITask | undefined {
  const selectedTaskSid = Flex.useFlexSelector((state: any) => state?.flex?.view?.selectedTaskSid);
  const tasks = Flex.useFlexSelector((state: any) => state?.flex?.worker?.tasks);
  if (propTask) return propTask;
  if (!selectedTaskSid || !tasks) return undefined;
  return typeof tasks.get === 'function' ? tasks.get(selectedTaskSid) : tasks[selectedTaskSid];
}

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    padding: '18px 20px 24px',
    fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    color: BRAND.ink,
    overflowY: 'auto',
    height: '100%',
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '0.14em',
    textTransform: 'uppercase',
    color: BRAND.accent,
    marginBottom: 14,
  },
  name: { fontSize: 20, fontWeight: 600, lineHeight: 1.2, letterSpacing: '-0.01em' },
  phone: { fontSize: 13, color: BRAND.muted, marginTop: 2, fontVariantNumeric: 'tabular-nums' },
  block: { marginTop: 18 },
  label: {
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '0.1em',
    textTransform: 'uppercase',
    color: BRAND.dim,
    marginBottom: 5,
  },
  journey: {
    display: 'inline-block',
    fontSize: 14,
    fontWeight: 600,
    color: BRAND.accent,
    background: BRAND.accentSoft,
    border: `1px solid ${BRAND.accentSoft}`,
    borderRadius: 6,
    padding: '5px 11px',
  },
  reason: { fontSize: 15, fontWeight: 500 },
  summary: { fontSize: 13.5, lineHeight: 1.6, color: BRAND.muted, whiteSpace: 'pre-wrap' },
  footer: {
    marginTop: 22,
    paddingTop: 12,
    borderTop: `1px solid ${BRAND.line}`,
    fontSize: 10.5,
    color: BRAND.dim,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    wordBreak: 'break-all',
  },
  empty: { fontSize: 13, color: BRAND.muted, lineHeight: 1.6 },
};

/** Bloco rotulado. Não renderiza nada quando o dado não veio. */
const Field: React.FC<{ label: string; children?: React.ReactNode; show?: boolean }> = ({
  label,
  children,
  show = true,
}) => {
  if (!show || !children) return null;
  return (
    <div style={styles.block}>
      <div style={styles.label}>{label}</div>
      {children}
    </div>
  );
};

/**
 * `task` é opcional porque, montado dentro de um `<Flex.Tab>`, ele quase nunca
 * chega — quem resolve é `useActiveTask`. Aceitamos a prop mesmo assim: ela é
 * mais direta quando existe, e é o que torna o componente testável.
 */
const CalllinkContextPanel: React.FC<{ task?: Flex.ITask }> = ({ task }) => {
  const active = useActiveTask(task);
  const ctx = extractCalllinkContext(active?.attributes);
  const temAlgo = hasUsableContext(ctx);

  return (
    <div style={styles.wrap}>
      <div style={styles.eyebrow}>Callink · Contexto do cliente</div>

      {!temAlgo && (
        <div style={styles.empty}>
          Esta task não trouxe contexto de jornada.
          <br />
          Os atributos seguem disponíveis na aba nativa de informações.
        </div>
      )}

      {ctx.customerName && <div style={styles.name}>{ctx.customerName}</div>}
      {ctx.phoneMasked && <div style={styles.phone}>{ctx.phoneMasked}</div>}

      <Field label="Jornada">
        {ctx.journey && <div style={styles.journey}>{ctx.journey}</div>}
      </Field>

      <Field label="Motivo">{ctx.reason && <div style={styles.reason}>{ctx.reason}</div>}</Field>

      <Field label="Resumo">{ctx.summary && <div style={styles.summary}>{ctx.summary}</div>}</Field>

      {ctx.sessionId && <div style={styles.footer}>{ctx.sessionId}</div>}
    </div>
  );
};

export default CalllinkContextPanel;

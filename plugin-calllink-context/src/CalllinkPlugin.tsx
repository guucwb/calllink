/**
 * Plugin Callink · contexto da jornada.
 *
 * Princípio: NÃO recriar o Flex. Tudo é adição por extension point oficial.
 * Permanecem 100% nativos o shell, a task list, o canvas, o seletor de status
 * e as ações de aceitar, transferir, wrap-up e concluir — inclusive todo o
 * caminho de MÍDIA. O plugin não intercepta nenhuma Action do Flex, não faz
 * chamada de rede e não guarda estado.
 *
 * Tasks de outras demos (Marisa, HCor, Bourbon, DPSP) não são afetadas: tudo é
 * filtrado por `attributes.demo === 'calllink'`.
 */

import React from 'react';
import * as Flex from '@twilio/flex-ui';
import { FlexPlugin } from '@twilio/flex-plugin';

import CalllinkContextPanel from './components/CalllinkContextPanel';
import CalllinkErrorBoundary from './components/CalllinkErrorBoundary';
import { isCalllinkTask, extractCalllinkContext } from './context';
import { FEATURES, BRAND } from './config';

const PLUGIN_NAME = 'CalllinkPlugin';

const isOurs = (task?: Flex.ITask): boolean => Boolean(task && isCalllinkTask(task.attributes));

/**
 * Linha compacta no item da lista, visível ANTES de aceitar: o agente já vê de
 * onde a pessoa veio e por quê.
 */
const TaskPreview: React.FC<{ task?: Flex.ITask }> = ({ task }) => {
  if (!isOurs(task)) return null;
  // Aqui a prop É a fonte correta: cada item da lista tem a SUA task, e usar o
  // selector devolveria a task selecionada — a mesma para todas as linhas.
  const { journey, reason } = extractCalllinkContext(task!.attributes);
  const linha = [journey, reason].filter(Boolean).join(' · ');

  return (
    <div style={{ fontSize: 11, color: BRAND.accent, letterSpacing: '0.03em', marginTop: 2 }}>
      CALLINK{linha ? ` · ${linha}` : ''}
    </div>
  );
};

export default class CalllinkPlugin extends FlexPlugin {
  constructor() {
    super(PLUGIN_NAME);
  }

  async init(flex: typeof Flex, _manager: Flex.Manager): Promise<void> {
    /* 1. Aba de contexto dentro do TaskCanvas NATIVO.
     *
     *    O conteúdo vai DENTRO do <Tab> — é assim que o Flex injeta a task nos
     *    filhos. O Error Boundary envolve somente o conteúdo: se o painel
     *    falhar, o canvas e a conversa continuam de pé.
     *
     *    sortOrder negativo põe o contexto como primeira aba: o agente não
     *    deveria precisar procurar essa informação com o cliente esperando. */
    if (FEATURES.contextTab) {
      flex.TaskCanvasTabs.Content.add(
        <Flex.Tab key="calllink" uniqueName="calllink" label="Callink">
          <CalllinkErrorBoundary>
            <CalllinkContextPanel />
          </CalllinkErrorBoundary>
        </Flex.Tab>,
        {
          sortOrder: -1,
          if: (props: { task?: Flex.ITask }) => isOurs(props.task),
        }
      );
    }

    /* 2. Prévia na lista de tasks — contexto antes mesmo do aceite. */
    if (FEATURES.taskListPreview) {
      flex.TaskListItem.Content.add(<TaskPreview key="calllink-preview" />, {
        sortOrder: 100,
        if: (props: { task?: Flex.ITask }) => isOurs(props.task),
      });
    }
  }
}

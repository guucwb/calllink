/**
 * Isola falhas do painel de contexto.
 *
 * Se o painel quebrar, o agente perde o CONTEXTO — mas não perde o
 * ATENDIMENTO. O canvas nativo, a conversa, o áudio e os controles de
 * transferir e encerrar continuam funcionando.
 */

import React from 'react';
import { BRAND } from '../config';

interface State {
  error: Error | null;
}

export default class CalllinkErrorBoundary extends React.Component<React.PropsWithChildren<unknown>, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // eslint-disable-next-line no-console
    console.error('[calllink] painel de contexto falhou:', error);
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div style={{ padding: 20, fontFamily: 'Inter, system-ui, sans-serif', color: BRAND.muted, fontSize: 13 }}>
          <p style={{ marginBottom: 8 }}>Não foi possível exibir o contexto desta jornada.</p>
          <p>Os atributos da task seguem disponíveis na aba nativa de informações.</p>
        </div>
      );
    }
    return this.props.children as React.ReactElement;
  }
}

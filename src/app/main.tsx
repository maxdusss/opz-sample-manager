import { Component, type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

/** Une erreur d'affichage ne laisse plus une page blanche : on montre le message, à copier pour le corriger. */
class Guard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error('sample/z :', error, info.componentStack);
    (error as Error & { where?: string }).where = info.componentStack ?? '';
  }

  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    const text = `${e.name}: ${e.message}\n\n${e.stack ?? ''}\n\nComposants :${(e as Error & { where?: string }).where ?? ''}`;
    return (
      <div className="page crash">
        <h1>sample/z a planté</h1>
        <p>Copie le texte ci-dessous et envoie-le : c’est ce qu’il faut pour corriger. Tes sons, kits et sets ne sont pas touchés.</p>
        <pre>{text}</pre>
        <p className="row">
          <button type="button" className="btn small" onClick={() => navigator.clipboard?.writeText(text)}>copier</button>
          <button type="button" className="btn small" onClick={() => location.reload()}>recharger</button>
          <button type="button" className="btn small ghost" onClick={() => {
            for (const k of Object.keys(localStorage)) if (/^samplez-(roll|seq|browser|inertia)/.test(k)) localStorage.removeItem(k);
            location.reload();
          }}>remettre l’affichage par défaut</button>
        </p>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(<StrictMode><Guard><App /></Guard></StrictMode>);

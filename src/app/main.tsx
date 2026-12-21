import { Component, type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { L, getLang } from '../i18n';
import './styles.css';

/** Une erreur d'affichage ne laisse plus une page blanche : on montre le message, à copier pour le corriger. */
class Guard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error('chumz :', error, info.componentStack);
    (error as Error & { where?: string }).where = info.componentStack ?? '';
  }

  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    const text = `${e.name}: ${e.message}\n\n${e.stack ?? ''}\n\n${L('Composants', 'Components')} :${(e as Error & { where?: string }).where ?? ''}`;
    return (
      <div className="page crash">
        <h1>{L('chumz a planté', 'chumz crashed')}</h1>
        <p>{L('Copie le texte ci-dessous et envoie-le : c’est ce qu’il faut pour corriger. Tes sons, kits et sets ne sont pas touchés.', 'Copy the text below and send it: it’s what’s needed to fix this. Your sounds, kits and sets are untouched.')}</p>
        <pre>{text}</pre>
        <p className="row">
          <button type="button" className="btn small" onClick={() => navigator.clipboard?.writeText(text)}>{L('copier', 'copy')}</button>
          <button type="button" className="btn small" onClick={() => location.reload()}>{L('recharger', 'reload')}</button>
          <button type="button" className="btn small ghost" onClick={() => {
            for (const k of Object.keys(localStorage)) if (/^samplez-(roll|seq|browser|inertia)/.test(k)) localStorage.removeItem(k);
            location.reload();
          }}>{L('remettre l’affichage par défaut', 'reset the layout')}</button>
        </p>
      </div>
    );
  }
}

document.documentElement.lang = getLang();
createRoot(document.getElementById('root')!).render(<StrictMode><Guard><App /></Guard></StrictMode>);

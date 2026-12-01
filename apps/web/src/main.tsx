import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/inter/latin-600.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import { readReadiness } from './readiness';
import './style.css';

function SystemStatus() {
  const [status, setStatus] = useState<'checking' | 'ready' | 'unavailable'>('checking');

  useEffect(() => {
    if (status !== 'checking') return;
    let active = true;
    void readReadiness().then(result => { if (active) setStatus(result); });
    return () => { active = false; };
  }, [status]);

  return (
    <>
      <header>Euroflow</header>
      <main>
        <h1>System status</h1>
        <section aria-label="Readiness">
          <div className="readout">
            <h2>API and database</h2>
            <span className="status" data-state={status} role="status">{status}</span>
          </div>
          <button disabled={status === 'checking'} onClick={() => setStatus('checking')}>
            Check again
          </button>
        </section>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<SystemStatus />);

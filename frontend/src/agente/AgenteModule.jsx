// Módulo Agente: las pantallas del agente de gineza-agent, servidas por el
// backend de Reportes (/api/gz → gineza). Mismo login que el resto del panel.
import { useMemo, useState } from 'react';
import { API_URL, getToken, clearToken } from '../api/client.js';
import { createApi } from './createApi.js';
import Agente from './pages/Agente.jsx';
import './agente.css';

const KEY = 'ar_panel_agente_platform';
const load = () => {
  try { const p = localStorage.getItem(KEY); return ['google', 'pinterest'].includes(p) ? p : 'meta'; } catch { return 'meta'; }
};

export default function AgenteModule({ onLogout }) {
  const [platform, setPlatformState] = useState(load);
  const setPlatform = (p) => {
    setPlatformState(p);
    try { localStorage.setItem(KEY, p); } catch { /* sin storage */ }
  };
  const [api, reportesApi] = useMemo(() => [`${API_URL}/api/gz`, `${API_URL}/api`].map((baseUrl) => createApi({
    baseUrl,
    getToken: () => getToken(),
    onAuthError: () => { clearToken(); onLogout?.(); },
  })), [onLogout]);

  return (
    <div className="nv-agent">
      <div className="nv-agent-head">
        <div className="nv-seg" role="tablist" aria-label="Plataforma del agente">
          {[['meta', 'Agente Meta'], ['google', 'Agente Google'], ['pinterest', 'Agente Pinterest']].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={platform === id} className={platform === id ? 'on' : ''} onClick={() => setPlatform(id)}>{label}</button>
          ))}
        </div>
        <span className="nv-mute">{platform === 'pinterest'
          ? 'Recomienda qué pausar, escalar o crear. Los cambios los hacés vos en Pinterest: el acceso es de solo lectura.'
          : 'Recomienda qué pausar, escalar o crear. Nada se ejecuta sin tu aprobación (salvo la pausa automática, si la prendés).'}</span>
      </div>
      <div className="gz">
        <Agente key={platform} api={api} reportesApi={reportesApi} platform={platform} />
      </div>
    </div>
  );
}

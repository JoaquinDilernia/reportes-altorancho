import { useState } from 'react';
import { usePolling } from '../../hooks/usePolling.js';
import { fmtDate, fmtDateTime, fmtMoney } from '../../lib/format.js';

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const WEEKDAYS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const monthLabel = (m) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const weekday = (ymd) => WEEKDAYS[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
const shift = (m, n) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)) - 1 + n, 1)).toISOString().slice(0, 7);

function versus(now, before) {
  if (!before) return 'Sin mes anterior completo';
  const diff = Math.round(((now - before) * 100) / before);
  return `${diff > 0 ? '+' : ''}${diff}% vs. mes anterior`;
}

// Gasto por día de todas las plataformas: es el mismo en el Agente Meta y en el Agente Google
export default function Consumos({ api }) {
  const [month, setMonth] = useState(null); // null: el mes en curso
  const { data, error } = usePolling(() => api.get(`/consumos${month ? `?month=${month}` : ''}`), [api, month], 300_000);
  if (!data) return error ? <p className="error">{error}</p> : <p className="muted">Cargando…</p>;
  const { platforms: ps } = data;
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '0 0 12px' }}>
        <button type="button" className="chip" aria-label="Mes anterior" disabled={data.month <= data.firstMonth} onClick={() => setMonth(shift(data.month, -1))}>‹</button>
        <h2 className="section-title" style={{ margin: 0 }}>{monthLabel(data.month)}</h2>
        <button type="button" className="chip" aria-label="Mes siguiente" disabled={data.isCurrent} onClick={() => setMonth(shift(data.month, 1))}>›</button>
        <span className="note" style={{ margin: 0 }}>Última lectura: {ps.map((p) => `${p.label} ${fmtDateTime(p.updatedAt)}`).join(' · ')}</span>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="cards">
        <div className="card">
          <div className="card-label">Total</div><div className="card-value">{fmtMoney(data.total)}</div>
          <div className="card-sub">{versus(data.total, data.prevTotal)}</div>
        </div>
        {ps.map((p) => (
          <div key={p.id} className="card">
            <div className="card-label">{p.label}</div><div className="card-value">{fmtMoney(p.total)}</div>
            <div className="card-sub">{versus(p.total, p.prevTotal)}</div>
          </div>
        ))}
        <div className="card">
          <div className="card-label">Promedio por día</div><div className="card-value">{fmtMoney(data.dailyAverage)}</div>
          <div className="card-sub">{data.isCurrent ? 'Sin contar hoy' : 'Todo el mes'}</div>
        </div>
      </div>
      {data.isCurrent && <p className="note" style={{ margin: '-6px 0 14px' }}>Se compara contra los mismos días del mes anterior ({fmtDate(data.prevRange.start)} al {fmtDate(data.prevRange.end)}).</p>}
      <div style={{ overflowX: 'auto' }}>
        <table className="simple" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><th>Día</th>{ps.map((p) => <th key={p.id}>{p.label}</th>)}<th>Total</th><th>Acumulado</th></tr></thead>
          <tbody>
            {[...data.days].reverse().map((d) => (
              <tr key={d.date}>
                <td>{weekday(d.date)} {fmtDate(d.date)}{d.partial && <span className="muted"> · en curso</span>}</td>
                {ps.map((p) => <td key={p.id}>{fmtMoney(d.spend[p.id])}</td>)}
                <td><strong>{fmtMoney(d.total)}</strong></td>
                <td className="muted">{fmtMoney(d.accumulated)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">Un guion quiere decir que no hay lectura de ese día. Se actualiza a las 8:00 (Meta) y 8:15 (Google), y después cada 4 horas{ps.some((p) => p.id === 'pinterest') ? '; Pinterest, cada 6 horas' : ''}.</p>
    </>
  );
}

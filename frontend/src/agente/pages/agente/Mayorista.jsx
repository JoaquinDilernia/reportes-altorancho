import { fmtMoney, fmtNumber } from '../../lib/format.js';
import { StatusBadge } from './shared.jsx';

const pct = (v, d = 0) => (v == null ? '—' : `${v.toFixed(d).replace('.', ',')}%`);

// Cambio contra la semana anterior. good: hacia dónde conviene que vaya ('up' | 'down'); sin eso, solo informa
function Change({ now, before, good }) {
  if (!before || now == null) return <div className="card-sub">Sin semana anterior para comparar</div>;
  const diff = Math.round(((now - before) * 100) / before);
  const worse = good && diff !== 0 && (diff > 0) !== (good === 'up');
  return <div className="card-sub" style={worse ? { color: 'var(--warn)' } : undefined}>{diff > 0 ? '+' : ''}{diff}% vs. 7 días antes</div>;
}

// Campaña de la tienda mayorista (altomayorista.com): se mide por visitas, no por compras
export default function Mayorista({ m }) {
  const { last7d: w, prev7d: p } = m;
  const cards = [
    { label: 'Gasto', value: fmtMoney(w.spend), now: w.spend, before: p.spend },
    { label: 'Visitas a la página', value: fmtNumber(w.landingPageViews), now: w.landingPageViews, before: p.landingPageViews, good: 'up' },
    { label: 'Costo por visita', value: fmtMoney(w.costPerLandingPageView), now: w.costPerLandingPageView, before: p.costPerLandingPageView, good: 'down' },
    { label: 'CTR', value: pct(w.ctr, 2), now: w.ctr, before: p.ctr, good: 'up' },
  ];
  return (
    <section>
      <h2 className="section-title">Mayorista · últimos 7 días</h2>
      {m.campaigns.map((c) => (
        <div key={c.id} className="row-sub" style={{ margin: '0 0 8px' }}>
          <span>{c.name}{c.dailyBudgetArs ? ` · ${fmtMoney(c.dailyBudgetArs)} por día` : ''}</span> <StatusBadge status={c.effectiveStatus} />
        </div>
      ))}
      {m.wrongLinkAds.length > 0 && (
        <div className="banner error" role="alert">
          <strong>Dentro de la campaña mayorista hay {m.wrongLinkAds.length === 1 ? '1 anuncio activo que lleva' : `${m.wrongLinkAds.length} anuncios activos que llevan`} a altorancho.com</strong> en vez de a altomayorista.com. Quien hace clic cae en la tienda minorista. Las demás campañas no se revisan por esto.
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {m.wrongLinkAds.map((a) => <li key={a.id}>{a.name}: <a href={a.link} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{a.link}</a></li>)}
          </ul>
        </div>
      )}
      <div className="cards">
        {cards.map((c) => (
          <div key={c.label} className="card">
            <div className="card-label">{c.label}</div><div className="card-value">{c.value}</div>
            <Change now={c.now} before={c.before} good={c.good} />
          </div>
        ))}
      </div>
      {w.landingRatePct != null && <p className="note" style={{ margin: "-6px 0 16px" }}>De cada 100 clics en el link, {w.landingRatePct} terminan de cargar la página.</p>}
    </section>
  );
}

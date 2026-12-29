import { fmtMoney } from '../../lib/format.js';
import Preguntas from './Preguntas.jsx';
import { FAMILY_LABEL, LastReport, StatusBadge, SummaryCards, familyLine, useRefresh } from './shared.jsx';

const budgetText = (o) => (o.dailyBudgetArs ? `${fmtMoney(o.dailyBudgetArs)} por día` : o.lifetimeBudgetArs ? `${fmtMoney(o.lifetimeBudgetArs)} en total` : null);

// Foto de la cuenta de Pinterest: solo se mira, los cambios se hacen en Pinterest
export default function ResumenPinterest({ api, data, reload }) {
  const snap = data.snapshot;
  const { refreshing, refresh } = useRefresh(api, '/pinads/overview', reload);
  return (
    <>
      {snap && <SummaryCards snap={snap} cap={data.settings.monthly_cap_ars} label="Pinterest" />}
      {snap?.last7d && Math.abs(snap.last7d.spend - snap.last7d.inCampaigns) > snap.last7d.spend * 0.1 && (
        <p className="banner error">La cuenta gastó {fmtMoney(snap.last7d.spend)} en 7 días, pero las campañas de abajo suman {fmtMoney(snap.last7d.inCampaigns)}: puede faltar algún dato.</p>
      )}
      <LastReport last={data.lastRun} schedule="8:30" />
      {!data.settings.agent_enabled && <p className="note">El análisis diario está apagado: se prende en Ajustes.</p>}
      <Preguntas api={api} base="/pinads" onChange={reload} limit={data.manualRuns} />

      {snap && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 className="section-title">Campañas</h2>
            <button type="button" className="chip" disabled={refreshing} onClick={refresh}>{refreshing ? 'Actualizando…' : 'Actualizar'}</button>
          </div>
          {snap.campaigns.length === 0 && <p className="muted">No hay campañas en la cuenta.</p>}
          {snap.campaigns.map((c) => <Campaign key={c.id} c={c} snap={snap} />)}
        </>
      )}
    </>
  );
}

function Campaign({ c, snap }) {
  return (
    <div className="tree">
      <Row o={c} sub={[FAMILY_LABEL[c.family], c.performancePlus ? 'Performance+' : null, budgetText(c)].filter(Boolean).join(' · ')} />
      {snap.adGroups.filter((g) => g.campaignId === c.id).map((g) => {
        const ads = snap.ads.filter((a) => a.adGroupId === g.id);
        return (
          <div key={g.id} className="tree-adset">
            <Row o={g} sub={budgetText(g)} />
            {ads.length > 0 && (
              <details>
                <summary className="note">{ads.length === 1 ? '1 anuncio' : `${ads.length} anuncios`}</summary>
                {ads.map((a) => <Row key={a.id} o={a} className="row tree-ad" link={a.pinId ? `https://www.pinterest.com/pin/${a.pinId}/` : null} />)}
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Row({ o, sub, link, className = 'row' }) {
  return (
    <div className={className} style={{ alignItems: 'center' }}>
      <div className="row-main">
        <div className="row-title">{link ? <a href={link} target="_blank" rel="noreferrer">{o.name}</a> : o.name}</div>
        {sub && <div className="row-sub">{sub}</div>}
        <div className="row-sub">{familyLine(o.family, o.platform7d)}</div>
      </div>
      <div className="row-side"><StatusBadge status={o.status} /></div>
    </div>
  );
}

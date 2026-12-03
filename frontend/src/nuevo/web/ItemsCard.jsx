import { useState } from 'react';
import { num } from '../format.js';
import { rate } from './webFormat.js';

const VIEWS = [
  ['topViewed', 'Más vistos', 'los productos con más vistas'],
  ['lowConversion', 'Mucho interés, poca venta', 'más de 2.000 vistas y la peor tasa de compra: precio, fotos, stock o el anuncio que los trae'],
  ['bestConversion', 'Mejor conversión', 'más de 1.000 vistas y la mejor tasa de compra'],
];

const SHOWN = 10;

export default function ItemsCard({ items, onOpenSku }) {
  const [view, setView] = useState('topViewed');
  const [all, setAll] = useState(false);
  const list = items[view] || [];
  const rows = all ? list : list.slice(0, SHOWN);
  const pick = (id) => { setView(id); setAll(false); };
  const hint = VIEWS.find(v => v[0] === view)[2];
  return (
    <section className="nv-card nv-sec">
      <div className="nv-titlebar">
        <div className="nv-h"><h2>Productos en la web</h2><span>{hint}</span></div>
        <div className="nv-seg" role="group" aria-label="Lista de productos">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" className={view === id ? 'on' : ''} aria-pressed={view === id} onClick={() => pick(id)}>{label}</button>
          ))}
        </div>
      </div>
      {list.length === 0 ? <p className="nv-empty">Ningún producto llega al mínimo de vistas en este período.</p> : (
        <div className="nv-tscroll">
          <table className="nv-table nv-compact">
            <thead>
              <tr><th>Producto</th><th className="r">Vistas</th><th className="r">Al carrito</th><th className="r">Compras</th><th className="r">% compra</th><th className="r">Stock web</th></tr>
            </thead>
            <tbody>
              {rows.map(i => (
                <tr key={i.name}>
                  <td>
                    {i.sku ? <button type="button" className="nv-link" onClick={() => onOpenSku(i.sku)}>{i.name}</button> : <span className="nv-name">{i.name}</span>}
                    <div className="nv-mute">{i.category}</div>
                  </td>
                  <td className="r">{num(i.views)}</td>
                  <td className="r">{num(i.carts)}</td>
                  <td className="r">{num(i.purchases)}</td>
                  <td className="r">{rate(i.buyRate)}</td>
                  <td className={`r${i.webStock === 0 ? ' nv-red' : ''}`}>{i.webStock == null ? '—' : num(i.webStock)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.length > SHOWN && (
        <button type="button" className="nv-link nv-more" onClick={() => setAll(a => !a)}>{all ? 'Ver menos' : `Ver los ${list.length}`}</button>
      )}
    </section>
  );
}

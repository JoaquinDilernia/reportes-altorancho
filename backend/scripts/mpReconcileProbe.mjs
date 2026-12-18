// Prueba técnica (Task 6): conciliar por API una línea del extracto de Mercado
// Pago (diario 35) contra el recibo del POS (línea 301), como lo hace
// administración a mano: débito 307 / crédito 301 (diferencia a 141).
// Por defecto SOLO LEE. Escribe únicamente con --write.
//
// Uso (desde Reportes/backend, con las credenciales de Odoo de Railway):
//   node scripts/mpReconcileProbe.mjs                       → modelos y líneas sin conciliar del diario 35
//   node scripts/mpReconcileProbe.mjs --mp <idMP>           → muestra la línea del extracto y su asiento
//   node scripts/mpReconcileProbe.mjs --payment <idPago>    → muestra el recibo y su asiento
//   node scripts/mpReconcileProbe.mjs --line <id> --payment <id>          → lo que haría (dry-run)
//   node scripts/mpReconcileProbe.mjs --line <id> --payment <id> --write  → lo hace
import { defaultOdoo as odoo } from '../posOdoo.mjs';
import { MP_JOURNAL_ID } from '../posMpService.mjs';
import { statementRefsOf, STATEMENT_PREFIXES, WRITEOFF_ACCOUNT_ID } from '../posMpOdoo.mjs';

const RECEIPTS_ACCOUNT_ID = 301; // Recibos pendientes
const MP_ACCOUNT_ID = 307; // 1.1.1.02.015 Mercado Pago

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const WRITE = args.includes('--write');
const cents = (n) => Math.round(Number(n) * 100);
const name = (m2o) => (Array.isArray(m2o) ? `${m2o[0]} ${m2o[1]}` : m2o || '-');

const LINE_FIELDS = ['id', 'account_id', 'partner_id', 'name', 'debit', 'credit', 'reconciled', 'full_reconcile_id', 'matching_number'];

async function moveLines(moveId) {
  return odoo.read('account.move.line', 'search_read', [[['move_id', '=', moveId]]], { fields: LINE_FIELDS });
}
function printLines(lines) {
  for (const l of lines) {
    console.log(`   - línea ${l.id} | ${name(l.account_id)} | debe ${l.debit} | haber ${l.credit} | partner ${name(l.partner_id)} | conciliada ${l.reconciled} ${l.matching_number || ''}`);
  }
}

async function readStLine(id) {
  const [l] = await odoo.read('account.bank.statement.line', 'read', [[Number(id)]],
    { fields: ['id', 'journal_id', 'payment_ref', 'amount', 'date', 'partner_id', 'move_id', 'is_reconciled'] });
  if (!l) throw new Error(`No existe la línea de extracto ${id}`);
  return l;
}
async function readPayment(id) {
  const [p] = await odoo.read('account.payment', 'read', [[Number(id)]],
    { fields: ['id', 'name', 'state', 'amount', 'date', 'partner_id', 'journal_id', 'move_id'] });
  if (!p) throw new Error(`No existe el recibo ${id}`);
  return p;
}
async function showStLine(l) {
  console.log(`Línea de extracto ${l.id} | ${l.payment_ref} | $${l.amount} | ${l.date} | diario ${name(l.journal_id)} | partner ${name(l.partner_id)} | conciliada ${l.is_reconciled}`);
  console.log(`  asiento ${name(l.move_id)}:`);
  printLines(await moveLines(l.move_id[0]));
}
async function showPayment(p) {
  console.log(`Recibo ${p.id} ${p.name} | ${p.state} | $${p.amount} | ${p.date} | diario ${name(p.journal_id)} | partner ${name(p.partner_id)}`);
  console.log(`  asiento ${name(p.move_id)}:`);
  printLines(await moveLines(p.move_id[0]));
}

async function overview() {
  const models = await odoo.read('ir.model', 'search_read',
    [[['model', 'in', ['bank.rec.widget', 'account.reconciliation.widget']]]], { fields: ['model'] });
  console.log('Modelos de conciliación presentes:', models.map((m) => m.model).join(', ') || 'ninguno');
  const domain = [['journal_id', '=', MP_JOURNAL_ID], ['is_reconciled', '=', false], ['amount', '>', 0], '|', '|',
    ...STATEMENT_PREFIXES.map((p) => ['payment_ref', '=like', `${p} %`])];
  const rows = await odoo.read('account.bank.statement.line', 'search_read', [domain],
    { fields: ['id', 'payment_ref', 'amount', 'date'], order: 'date desc, id desc', limit: 15 });
  console.log(`Últimas ${rows.length} líneas de ingreso sin conciliar del diario ${MP_JOURNAL_ID}:`);
  for (const r of rows) console.log(`   - ${r.id} | ${r.date} | ${r.payment_ref} | $${r.amount}`);
}

async function plan(stLineId, paymentId) {
  const st = await readStLine(stLineId);
  const pay = await readPayment(paymentId);
  await showStLine(st);
  await showPayment(pay);
  const problems = [];
  if (st.journal_id?.[0] !== MP_JOURNAL_ID) problems.push(`la línea no es del diario ${MP_JOURNAL_ID}`);
  if (st.is_reconciled) problems.push('la línea ya está conciliada');
  if (pay.state !== 'posted') problems.push(`el recibo está en estado ${pay.state}, no posted`);
  const stLines = await moveLines(st.move_id[0]);
  const liquidity = stLines.filter((l) => l.account_id?.[0] === MP_ACCOUNT_ID);
  const others = stLines.filter((l) => l.account_id?.[0] !== MP_ACCOUNT_ID);
  if (liquidity.length !== 1) problems.push(`el asiento del extracto tiene ${liquidity.length} líneas en 307`);
  if (others.length !== 1) problems.push(`el asiento del extracto tiene ${others.length} contrapartidas (se espera 1 de suspenso)`);
  const payLines = (await moveLines(pay.move_id[0])).filter((l) => l.account_id?.[0] === RECEIPTS_ACCOUNT_ID);
  if (payLines.length !== 1) problems.push(`el recibo tiene ${payLines.length} líneas en 301`);
  else if (payLines[0].reconciled) problems.push('la línea 301 del recibo ya está conciliada');
  const diff = cents(st.amount) - cents(pay.amount); // > 0: entró más de lo cobrado
  if (Math.abs(diff) > 100) problems.push(`diferencia de $${diff / 100}, más de $1`);

  const suspense = others[0];
  const partnerId = pay.partner_id?.[0] || false;
  const commands = [
    [1, liquidity[0]?.id, { partner_id: partnerId }],
    [1, suspense?.id, { account_id: RECEIPTS_ACCOUNT_ID, partner_id: partnerId, credit: Number(pay.amount), debit: 0 }],
  ];
  if (diff) {
    commands.push([0, 0, {
      account_id: WRITEOFF_ACCOUNT_ID, partner_id: false, name: 'Ajuste por redondeo',
      credit: diff > 0 ? diff / 100 : 0, debit: diff < 0 ? -diff / 100 : 0,
    }]);
  }
  console.log('\nPlan:');
  console.log(`  1. Pasar a borrador el asiento ${name(st.move_id)}`);
  console.log(`  2. Línea ${suspense?.id} (suspenso) → cuenta 301, partner ${name(pay.partner_id)}, haber ${pay.amount}`);
  if (diff) console.log(`     + línea a 141 Ajuste por redondeo: ${diff > 0 ? 'haber' : 'debe'} ${Math.abs(diff) / 100}`);
  console.log(`  3. Publicar el asiento`);
  console.log(`  4. Conciliar la línea 301 del extracto con la línea ${payLines[0]?.id} (301) del recibo`);
  if (problems.length) {
    console.log('\nNO se puede seguir:\n  - ' + problems.join('\n  - '));
    process.exit(2);
  }
  return { st, suspense, payLine: payLines[0], commands };
}

async function execute({ st, suspense, payLine, commands }) {
  const moveId = st.move_id[0];
  console.log('\nEscribiendo en Odoo…');
  await odoo.write('account.move', 'button_draft', [[moveId]]);
  console.log('  ✓ borrador');
  await odoo.write('account.move', 'write', [[moveId], { line_ids: commands }]);
  console.log('  ✓ contrapartida a 301');
  await odoo.write('account.move', 'action_post', [[moveId]]);
  console.log('  ✓ publicado');
  await odoo.write('account.move.line', 'reconcile', [[suspense.id, payLine.id]]);
  console.log('  ✓ conciliado');
  console.log('\nResultado:');
  await showStLine(await readStLine(st.id));
}

const line = opt('--line');
const payment = opt('--payment');
const mp = opt('--mp');
if (line && payment) {
  const p = await plan(line, payment);
  if (WRITE) await execute(p);
  else console.log('\n(dry-run: no se escribió nada. Para hacerlo: --write)');
} else if (mp) {
  const rows = await odoo.read('account.bank.statement.line', 'search_read',
    [[['journal_id', '=', MP_JOURNAL_ID], ['payment_ref', 'in', statementRefsOf(mp)]]], { fields: ['id'] });
  if (!rows.length) console.log(`No hay línea del pago ${mp} en el extracto`);
  for (const r of rows) await showStLine(await readStLine(r.id));
} else if (payment) {
  await showPayment(await readPayment(payment));
} else {
  await overview();
}

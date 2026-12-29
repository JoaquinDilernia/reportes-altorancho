// Módulo Ventas: lo que era el backend de gineza-agent (altorancho-ventas),
// dentro de Reportes. Pedidos de Tienda Nube con su atribución, gasto de Meta
// y Google, GA4 y los agentes de pauta, sobre Postgres.
//
// Se prende con DATABASE_URL. Las variables aceptan un override VENTAS_<NOMBRE>
// (p. ej. VENTAS_META_ACCESS_TOKEN) para no chocar con las de Reportes.
//
// Dos modos, para poder convivir con el servicio viejo durante el corte:
// - pasivo (default): lee y sirve la API (tablero, listado, agente a demanda).
//   No corre crons ni toca corridas ajenas al arrancar.
// - dueño (VENTAS_JOBS=on): además corre los crons (pedidos, gasto, GA4,
//   agentes 08:00/08:15) y ordena el estado al arrancar. Uno solo por base.
import cron from 'node-cron';
import Anthropic from '@anthropic-ai/sdk';
import { createPgDb } from './src/db/index.js';
import { migrate } from './src/db/migrate.js';
import { createOrdersRepo } from './src/repo/orders.js';
import { createMetaRepo } from './src/repo/meta.js';
import { createSyncRunsRepo } from './src/repo/syncRuns.js';
import { createReportsRepo } from './src/repo/reports.js';
import { createTiendanubeClient } from './src/services/tiendanube.js';
import { createMetaClient } from './src/services/meta.js';
import { createMetaGate } from './src/services/metaGate.js';
import { createOrderSync } from './src/sync/orders.js';
import { createCheckoutSync } from './src/sync/checkouts.js';
import { createMetaSync } from './src/sync/meta.js';
import { createUrlTagger } from './src/sync/urlTagger.js';
import { createJobRunner } from './src/sync/jobs.js';
import { createJobCatalog } from './src/jobsCatalog.js';
import { artDate, addDays } from './src/engine/dates.js';
import { createAdsRepo } from './src/repo/ads.js';
import { adsConfigFromEnv, createMetaAgentRunner, createExecutor, createIdentity } from './src/ads/agent.js';
import { createAdsChat } from './src/ads/chat.js';
import { createMetaBaselineTaker } from './src/ads/baseline.js';
import { createAdsRouter, createMetaSnapshots } from './src/routes/ads.js';
import { patchSnapshot } from './src/ads/snapshotPatch.js';
import { createGoogleAdsClient } from './src/services/googleAds.js';
import { createGoogleExecutor } from './src/gads/executor.js';
import { createGoogleAgentRunner } from './src/gads/agent.js';
import { createGoogleChat } from './src/gads/chat.js';
import { createGoogleBaselineTaker } from './src/gads/baseline.js';
import { createGadsRouter } from './src/routes/gads.js';
import { createPinterestClient } from './src/services/pinterest.js';
import { createPinterestAgentRunner, createPinterestChat } from './src/pinads/agent.js';
import { createPinterestBaselineTaker } from './src/pinads/snapshot.js';
import { createPinadsRouter, createPinterestSnapshots } from './src/routes/pinads.js';
import { createGoogleRepo } from './src/repo/google.js';
import { createGa4Client } from './src/services/ga4.js';
import { createGa4Repo } from './src/repo/ga4.js';
import { createGa4Sync } from './src/sync/ga4.js';
import { createIngestRouter } from './src/routes/ingest.js';
import { createWebhookRouter } from './src/routes/webhooks.js';
import { createApiRouter } from './src/routes/api.js';
import { createTrackingRepo } from './src/repo/tracking.js';
import { createTrackRouter, createTrackApiRouter } from './src/routes/track.js';

export function ventasEnv(source = process.env) {
  const get = (k) => source[`VENTAS_${k}`] || source[k] || undefined;
  return {
    databaseUrl: get('DATABASE_URL'),
    jobs: /^(on|1|true)$/i.test(source.VENTAS_JOBS || ''),
    tnStoreId: get('TIENDANUBE_STORE_ID') || source.TN_STORE_ID,
    tnToken: get('TIENDANUBE_TOKEN') || source.TN_ACCESS_TOKEN,
    tnWebhookSecret: get('TIENDANUBE_WEBHOOK_SECRET'),
    metaToken: get('META_ACCESS_TOKEN'),
    metaAccountId: get('META_ACCOUNT_ID') || (source.META_AD_ACCOUNT_ID || '').replace(/^act_/, '') || undefined,
    anthropicKey: get('ANTHROPIC_API_KEY'),
    agentModel: get('ADS_AGENT_MODEL'),
    gadsServiceAccount: get('GOOGLE_ADS_SERVICE_ACCOUNT'),
    gadsCustomerId: get('GOOGLE_ADS_CUSTOMER_ID'),
    ga4ServiceAccount: get('GA4_SERVICE_ACCOUNT'),
    ga4PropertyId: get('GA4_PROPERTY_ID'),
    googleIngestToken: get('GOOGLE_INGEST_TOKEN'),
    adsConfig: adsConfigFromEnv(Object.fromEntries(['META_ADS_PAGE_ID', 'META_ADS_IG_USER_ID', 'META_ADS_PIXEL_ID', 'STORE_URL'].map((k) => [k, get(k)]))),
  };
}

export const isVentasConfigured = (source = process.env) => Boolean(ventasEnv(source).databaseUrl);

const need = (v, name) => {
  if (!v) throw new Error(`Ventas: falta ${name}`);
  return v;
};

// opts.db: una base ya abierta (tests con PGlite); si no, se conecta a DATABASE_URL.
// opts.pinterest: { get, accountId } para leer Pinterest (el token lo maneja Reportes); sin eso, su agente avisa que falta conectar.
export async function startVentas(source = process.env, { log = console, db: injected, pinterest: pinterestAccess } = {}) {
  const e = ventasEnv(source);
  const db = injected || createPgDb(need(e.databaseUrl, 'DATABASE_URL'));
  const applied = await migrate(db);
  if (applied.length) log.log('[ventas] migraciones aplicadas:', applied.join(', '));

  const syncRuns = createSyncRunsRepo(db);
  const ordersRepo = createOrdersRepo(db);
  const metaRepo = createMetaRepo(db);
  const reports = createReportsRepo(db);
  const tn = createTiendanubeClient({ storeId: need(e.tnStoreId, 'TIENDANUBE_STORE_ID'), token: need(e.tnToken, 'TIENDANUBE_TOKEN') });
  // Dos clientes sobre el mismo control de llamadas: metaJobs (crons, corridas, foto) se dosifica y espera los bloqueos;
  // meta (lo que hace una persona en el panel) avisa enseguida cuánto falta
  const metaOpts = { accessToken: need(e.metaToken, 'META_ACCESS_TOKEN'), accountId: need(e.metaAccountId, 'META_ACCOUNT_ID'), gate: createMetaGate() };
  const metaJobs = createMetaClient(metaOpts);
  const meta = createMetaClient({ ...metaOpts, waitOnLimit: false });
  const orderSync = createOrderSync({ tn, ordersRepo });
  const metaSync = createMetaSync({ meta: metaJobs, metaRepo, ordersRepo });
  const urlTagger = createUrlTagger({ meta: metaJobs, metaRepo });
  const jobs = createJobRunner({ syncRuns });
  const ga4Sync = e.ga4ServiceAccount && e.ga4PropertyId
    ? createGa4Sync({ ga4: createGa4Client({ serviceAccountJson: e.ga4ServiceAccount, propertyId: e.ga4PropertyId }), ga4Repo: createGa4Repo(db) })
    : null;
  const checkoutSync = createCheckoutSync({ tn, db });
  const jobCatalog = createJobCatalog({ orderSync, metaSync, ga4Sync, checkoutSync, ordersRepo, syncRuns });
  const runJob = (name) => jobs.run(jobCatalog[name].source, jobCatalog[name].fn);

  const adsRepo = createAdsRepo(db);
  const identity = createIdentity({ meta, config: e.adsConfig });
  const snapshots = createMetaSnapshots({ meta: metaJobs, reports });
  const executorOpts = {
    repo: adsRepo, config: e.adsConfig, identity,
    onChange: (tool, input) => snapshots.patch((s) => patchSnapshot(s, tool, input)),
  };
  const execute = createExecutor({ meta, ...executorOpts });
  const anthropic = new Anthropic({ apiKey: need(e.anthropicKey, 'ANTHROPIC_API_KEY') });
  const startAdsRun = createMetaAgentRunner({
    anthropic, meta: metaJobs, reports, repo: adsRepo, execute: createExecutor({ meta: metaJobs, ...executorOpts }), identity, snapshots, model: e.agentModel });
  const adsChat = createAdsChat({ anthropic, meta, reports, repo: adsRepo, identity, snapshots, model: e.agentModel });
  const takeMetaBaseline = createMetaBaselineTaker({ meta: metaJobs, repo: adsRepo });

  const gads = e.gadsServiceAccount && e.gadsCustomerId
    ? createGoogleAdsClient({ serviceAccountJson: e.gadsServiceAccount, customerId: e.gadsCustomerId })
    : null;
  const gadsRepo = createAdsRepo(db, { platform: 'google' });
  const gadsExecute = gads ? createGoogleExecutor({ gads, repo: gadsRepo }) : null;
  const startGadsRun = gads ? createGoogleAgentRunner({ anthropic, gads, repo: gadsRepo, execute: gadsExecute, model: e.agentModel }) : null;
  const gadsChat = gads ? createGoogleChat({ anthropic, gads, repo: gadsRepo, model: e.agentModel }) : null;
  const takeGoogleBaseline = gads ? createGoogleBaselineTaker({ gads, repo: gadsRepo }) : undefined;

  // Pinterest: solo lectura, el agente recomienda y los cambios los hace una persona
  const pinterest = pinterestAccess ? createPinterestClient(pinterestAccess) : null;
  const pinRepo = createAdsRepo(db, { platform: 'pinterest' });
  const pinSnapshots = pinterest ? createPinterestSnapshots({ pinterest }) : null;
  const startPinRun = pinterest ? createPinterestAgentRunner({ anthropic, repo: pinRepo, snapshots: pinSnapshots, model: e.agentModel }) : null;
  const pinChat = pinterest ? createPinterestChat({ anthropic, pinterest, repo: pinRepo, snapshots: pinSnapshots, model: e.agentModel }) : null;
  const takePinterestBaseline = pinterest ? createPinterestBaselineTaker({ pinterest, repo: pinRepo }) : undefined;

  async function onOrderEvent(event) {
    try {
      await orderSync.syncOrder(event.id);
    } catch (err) {
      log.error(`[ventas webhook] orden ${event.id}:`, err);
      const id = await syncRuns.start('tn_webhook');
      await syncRuns.finish(id, { status: 'error', error: `orden ${event.id}: ${err.message}` });
    }
  }

  // Rutas de la API de gineza, sin su auth: Reportes pone la suya adelante.
  // El del agente va primero: sus rutas fijas (/ads/overview…) si no las agarra GET /ads/:id
  const trackingRepo = createTrackingRepo(db);
  const trackRouter = createTrackRouter({ repo: trackingRepo, log });
  const apiRouters = [
    createTrackApiRouter({ repo: trackingRepo }),
    createAdsRouter({ repo: adsRepo, meta, reports, startRun: startAdsRun, execute, identity, config: e.adsConfig, takeBaseline: takeMetaBaseline, chatReply: adsChat, snapshots }),
    createGadsRouter({ repo: gadsRepo, gads, startRun: startGadsRun, execute: gadsExecute, config: e.adsConfig, takeBaseline: takeGoogleBaseline, chatReply: gadsChat }),
    createPinadsRouter({ repo: pinRepo, pinterest, snapshots: pinSnapshots, startRun: startPinRun, takeBaseline: takePinterestBaseline, chatReply: pinChat }),
    createApiRouter({ reports, syncRuns, metaRepo, urlTagger, jobs, jobCatalog }),
  ];
  const webhookRouter = createWebhookRouter({ secret: e.tnWebhookSecret, onOrderEvent });
  const ingestRouter = createIngestRouter({ token: e.googleIngestToken, googleRepo: createGoogleRepo(db), syncRuns });

  async function ownStartup() {
    await syncRuns.markStaleRunning();
    // Primera vez: traer 90 días de checkouts abandonados
    const { rows: [ck] } = await db.query('SELECT count(*)::int AS n FROM tn_checkouts');
    if (!ck.n) runJob('tn-checkouts-backfill').catch((err) => log.error('[ventas] checkouts:', err.message));
    await adsRepo.markStaleRuns();
    await gadsRepo.markStaleRuns();
    await pinRepo.markStaleRuns();
    await adsRepo.releaseStuckCreatives();
    await gadsRepo.releaseStuckCreatives();
    for (const [repo, take, label] of [[adsRepo, takeMetaBaseline, 'ads'], [gadsRepo, takeGoogleBaseline, 'gads']]) {
      if (!take) continue;
      try {
        const settings = await repo.getSettings();
        if (settings.agent_enabled && (await repo.lastBaseline()) === undefined) await take('deploy');
      } catch (err) {
        log.error(`[ventas ${label}] no pude guardar la línea de base al desplegar:`, err);
      }
    }
  }

  // Mismos horarios que tenía el servicio altorancho-ventas.
  function scheduleJobs() {
    const TZ = { timezone: 'America/Argentina/Buenos_Aires' };
    cron.schedule('5 * * * *', () => runJob('tn-incremental'), TZ);
    cron.schedule('15 * * * *', async () => {
      await runJob('meta-catalog-recent');
      await jobs.run('meta_spend', () => {
        const today = artDate();
        return metaSync.syncSpend(addDays(today, -1), today);
      });
    }, TZ);
    cron.schedule('0 5 * * *', () => runJob('meta-spend'), TZ);
    cron.schedule('30 3 * * *', () => runJob('meta-catalog'), TZ);
    cron.schedule('0 8 * * *', async () => {
      await runJob('meta-spend');
      await runJob('tn-incremental');
      try {
        const { done } = await startAdsRun('daily');
        log.log(`[ventas ads] corrida diaria: ${(await done).status}`);
      } catch (err) {
        log.error('[ventas ads] corrida diaria no arrancó:', err.message);
      }
    }, TZ);
    if (startGadsRun) {
      cron.schedule('15 8 * * *', async () => {
        try {
          const { done } = await startGadsRun('daily');
          log.log(`[ventas gads] corrida diaria: ${(await done).status}`);
        } catch (err) {
          log.error('[ventas gads] corrida diaria no arrancó:', err.message);
        }
      }, TZ);
    }
    if (startPinRun) {
      cron.schedule('30 8 * * *', async () => {
        try {
          const { done } = await startPinRun('daily');
          log.log(`[ventas pinads] corrida diaria: ${(await done).status}`);
        } catch (err) {
          log.error('[ventas pinads] corrida diaria no arrancó:', err.message);
        }
      }, TZ);
    }
    if (ga4Sync) cron.schedule('40 * * * *', () => runJob('ga4'), TZ);
    cron.schedule('25 * * * *', () => runJob('tn-checkouts'), TZ);
    // Recorridos: se guardan ~13 meses
    cron.schedule('20 4 * * *', () => trackingRepo.purge().catch((err) => log.error('[track] purga:', err.message)), TZ);
  }

  return {
    db,
    reports,
    apiRouters,
    webhookRouter,
    ingestRouter,
    trackRouter,
    trackingRepo,
    ownsJobs: e.jobs,
    // Lo llama el server (no los scripts ni los tests).
    async startJobs() {
      if (!e.jobs) {
        log.log('[ventas] modo pasivo: sin crons (VENTAS_JOBS no está prendido)');
        return;
      }
      await ownStartup();
      scheduleJobs();
      log.log('[ventas] crons prendidos (este servicio es el dueño de la base)');
    },
    health: async () => {
      await db.query('SELECT 1');
      return true;
    },
  };
}

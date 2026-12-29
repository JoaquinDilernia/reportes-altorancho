import express from 'express';
import { httpError } from '../repo/ads.js';
import { manualRunLimit } from '../ads/runLimit.js';
import { buildPinterestSnapshot } from '../pinads/snapshot.js';
import { pinterestExecute } from '../pinads/agent.js';
import { mountChatRoutes } from './chats.js';
import { mountAgentRoutes, wrap, createSnapshotCache, agentErrorHandler } from './agentRoutes.js';

export const createPinterestSnapshots = ({ pinterest }) => createSnapshotCache(() => buildPinterestSnapshot({ pinterest }), { ttlMs: 30 * 60_000, minRefreshMs: 60_000 });

// pinterest/startRun pueden faltar: el panel avisa qué falta configurar
export function createPinadsRouter({ repo, pinterest, snapshots, startRun, takeBaseline, chatReply }) {
  const r = express.Router();
  const need = (_req, _res, next) => next(pinterest ? undefined : httpError(503, 'Falta conectar Pinterest en el servidor.'));

  r.get('/pinads/overview', wrap(async (req, res) => {
    const [settings, runs, pendingCount, openQuestions, manual] = await Promise.all([
      repo.getSettings(), repo.listRuns(1), repo.countPending(), repo.countOpenQuestions(), repo.recentManualRuns(),
    ]);
    const { data, error } = pinterest ? await snapshots.forPanel(req.query.refresh === '1') : { data: null, error: null };
    res.json({
      configured: { pinterest: Boolean(pinterest), agent: Boolean(startRun) },
      settings, lastRun: runs[0] ?? null, manualRuns: manualRunLimit(manual), pendingCount, openQuestions, snapshot: data, pinterestError: error,
    });
  }));

  mountAgentRoutes(r, { base: '/pinads', repo, startRun, execute: pinterestExecute, need, takeBaseline });
  mountChatRoutes(r, { base: '/pinads', repo, chatReply, missing: 'Falta conectar Pinterest y la clave de Claude en el servidor.' });
  r.use(agentErrorHandler('api pauta pinterest'));
  return r;
}

// Worker da varredura (tests/sweep.test.mjs): roda uma lista de partidas
// completas em sequência dentro de uma thread (worker_threads) e devolve um
// resultado por partida. O teste principal dispara 4 workers em paralelo —
// cada worker roda o código real do jogo (js/app.js em jsdom) com sementes
// diferentes, então são muitas partidas ao mesmo tempo sem dividir o mesmo
// baralho/sala.
import { parentPort, workerData } from 'node:worker_threads';
import { FakeHub, playBotGame, playPassGame, playOnlineGame } from './helpers.mjs';

const results = [];
for (const job of workerData.jobs) {
  const t0 = Date.now();
  let r;
  try {
    if (job.mode === 'bots') {
      r = await playBotGame(job);
    } else if (job.mode === 'pass') {
      r = await playPassGame(job);
    } else if (job.mode === 'online') {
      r = await playOnlineGame({ ...job, transport: 'fake', hub: new FakeHub() });
    } else {
      throw new Error(`modo desconhecido: ${job.mode}`);
    }
    // Condição de vitória válida (clássico: 3 trincas ou a de 7; picante:
    // 2 conectadas com diferença 7 ou a de 7). A trinca de 7 pode encerrar
    // o jogo com só 2 trincas no total.
    const b = r.trios?.brackets ?? r.hostTrios?.brackets ?? [];
    const counts = r.trios?.counts ?? r.hostTrios?.counts ?? [];
    const connected = b.some((a, i) => b.some((c, j) => i !== j && Math.abs(a - c) === 7));
    const winOk = b.includes(7)
      || (job.ruleMode === 'classic' && Math.max(0, ...counts) >= 3)
      || (job.ruleMode === 'spicy' && connected);
    results.push({
      ...job,
      ms: Date.now() - t0,
      finished: r.finished,
      turns: r.turns,
      triosTotal: r.trios?.total ?? r.hostTrios?.total ?? 0,
      triosByRole: r.triosByRole ?? null,
      winOk,
      winner: r.winner?.winner ?? r.winnerHost?.winner ?? null,
      reason: r.winner?.reason ?? r.winnerHost?.reason ?? null,
      stuck: r.stuck ?? null,
      syncDiffs: (r.syncDiffs ?? []).length,
      errors: (r.errors ?? []).length + (r.hostErrors?.length ?? 0) + (r.guestErrors?.length ?? 0),
    });
  } catch (e) {
    results.push({ ...job, ms: Date.now() - t0, finished: false, error: String(e?.stack ?? e) });
  }
}
parentPort.postMessage(results);

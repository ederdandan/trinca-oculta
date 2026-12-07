// Varredura em paralelo: muitas partidas completas, em muitas combinações
// e muitos baralhos (sementes), rodando ao mesmo tempo em 4 worker threads.
//
// Combinações: 1v1 e 2v2 × clássico e picante × (bots, passar o celular,
// online via FakeBroadcastChannel). Cada partida é jogada até o fim pelo
// jogador de teste (memória perfeita do que a tela mostra) e tem que
// terminar com uma condição de vitória válida, sem travar, sem divergência
// host↔convidado e sem erro de JS. Qualquer partida que não terminar é
// reportada com combinação + semente (é assim que um bug intermitente
// aparece) e o teste falha.
//
// O modo online aqui usa o transporte fake (isolado por partida); o caminho
// BroadcastChannel real é coberto por tests/online.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function runWorker(jobs) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(ROOT, 'sweep-worker.mjs'), { workerData: { jobs } });
    w.once('message', (results) => resolve(results));
    w.once('error', reject);
    w.once('exit', (code) => {
      if (code !== 0) reject(new Error(`worker saiu com código ${code}`));
    });
  });
}

test('varredura: muitas partidas em paralelo (bots/pass/online × 1v1/2v2 × clássico/picante)', async () => {
  const jobs = [];
  // Contra bot: 4 combinações × 6 baralhos.
  for (const format of ['1v1', '2v2']) {
    for (const ruleMode of ['classic', 'spicy']) {
      for (const seed of [101, 102, 103, 104, 105, 106]) {
        jobs.push({ mode: 'bots', format, ruleMode, seed });
      }
    }
  }
  // Passar o celular: 2 combinações × 4 baralhos.
  for (const format of ['1v1', '2v2']) {
    for (const seed of [111, 112, 113, 114]) {
      jobs.push({ mode: 'pass', format, ruleMode: 'classic', seed });
    }
  }
  // Online (fake): 4 combinações × 3 baralhos.
  for (const format of ['1v1', '2v2']) {
    for (const ruleMode of ['classic', 'spicy']) {
      for (const seed of [121, 122, 123]) {
        jobs.push({ mode: 'online', format, ruleMode, seed });
      }
    }
  }
  const t0 = Date.now();
  const WORKERS = 4;
  const chunks = Array.from({ length: WORKERS }, (_, i) => jobs.filter((_, j) => j % WORKERS === i));
  const all = (await Promise.all(chunks.map(runWorker))).flat();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  // Relatório por combinação.
  const byKey = new Map();
  for (const r of all) {
    const key = `${r.mode} ${r.format}/${r.ruleMode}`;
    const e = byKey.get(key) ?? { games: 0, finished: 0, turns: 0, triosTotal: 0, triosHost: 0, triosGuest: 0, triosBot: 0, sevenWins: 0, ms: 0 };
    e.games += 1;
    e.finished += r.finished ? 1 : 0;
    e.turns += r.turns ?? 0;
    e.ms += r.ms ?? 0;
    e.triosTotal += r.triosTotal ?? 0;
    const t = r.triosByRole;
    if (t && typeof t.host === 'number') { e.triosHost += t.host; e.triosGuest += t.guest; e.triosBot += t.bot; }
    if (r.reason?.includes('TRINCA DE 7')) e.sevenWins += 1;
    byKey.set(key, e);
  }
  console.log(`  varredura: ${all.length} partidas em ${secs}s (${WORKERS} workers)`);
  for (const [key, e] of [...byKey.entries()].sort()) {
    const byRole = e.triosHost + e.triosGuest + e.triosBot > 0
      ? ` (host=${e.triosHost} convidado=${e.triosGuest} bots=${e.triosBot})` : '';
    console.log(`    ${key}: ${e.finished}/${e.games} terminaram, média ${(e.turns / Math.max(1, e.games)).toFixed(1)} turnos, trincas no total=${e.triosTotal}${byRole}, vitórias por trinca de 7: ${e.sevenWins}`);
  }
  const problems = all.filter((r) => !r.finished || r.stuck || !r.winOk || r.syncDiffs > 0 || r.errors > 0 || r.error);
  if (problems.length) {
    console.log('  partidas com problema:');
    for (const p of problems) {
      console.log(`    ${p.mode} ${p.format}/${p.ruleMode} seed ${p.seed}: fim=${p.finished} winOk=${p.winOk} travou=${JSON.stringify(p.stuck)} syncDiffs=${p.syncDiffs} errosJS=${p.errors} ${p.error ?? ''}`);
    }
  }
  assert.equal(problems.length, 0, `${problems.length} partida(s) com problema (ver o relatório acima): ${problems.map((p) => `${p.mode} ${p.format}/${p.ruleMode} seed ${p.seed}`).join(', ')}`);
  assert.equal(all.length, jobs.length, `a varredura tinha que rodar ${jobs.length} partidas`);
});

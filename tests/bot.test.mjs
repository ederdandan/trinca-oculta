// Regressão contra bot + modo passar o celular.
// As partidas rodam em paralelo (Promise.all): cada jogo é um cliente jsdom
// independente, com sua própria semente.
import test from 'node:test';
import assert from 'node:assert/strict';
import { playBotGame, playPassGame } from './helpers.mjs';

const COMBOS = [
  { format: '1v1', ruleMode: 'classic' },
  { format: '1v1', ruleMode: 'spicy' },
  { format: '2v2', ruleMode: 'classic' },
  { format: '2v2', ruleMode: 'spicy' },
];

function assertGameFinished(r, label) {
  assert.ok(r.finished, `${label}: o jogo tinha que terminar — travou? ${JSON.stringify(r.stuck)}`);
  assert.ok(!r.stuck, `${label}: o jogo não podia travar: ${JSON.stringify(r.stuck)}`);
  assert.deepEqual(r.errors, [], `${label}: sem erros de JS: ${JSON.stringify(r.errors)}`);
  // Fim válido: 3 trincas (ou 2 conectadas no picante) OU a trinca de 7
  // (vitória instantânea — o jogo pode terminar com só 2 trincas no total).
  const b = r.trios.brackets;
  const connected = b.some((a, i) => b.some((c, j) => i !== j && Math.abs(a - c) === 7));
  const winOk = b.includes(7)
    || (r.ruleMode === 'classic' && Math.max(...r.trios.counts) >= 3)
    || (r.ruleMode === 'spicy' && connected);
  assert.ok(winOk, `${label}: fim sem condição de vitória válida, placar ${JSON.stringify(r.trios)}`);
}

test('contra bot: partidas completas em todas as combinações (paralelo)', { timeout: 180000 }, async () => {
  const jobs = [];
  for (const combo of COMBOS) {
    for (const seed of [11, 12]) jobs.push({ ...combo, seed });
  }
  const results = await Promise.all(jobs.map((j) => playBotGame(j)));
  for (const r of results) {
    assertGameFinished(r, `bot ${r.format} ${r.ruleMode} seed ${r.seed}`);
  }
  const byCombo = {};
  for (const r of results) {
    const k = `${r.format}/${r.ruleMode}`;
    byCombo[k] = byCombo[k] || [];
    byCombo[k].push(`${r.seed}:${r.turns}turnos:${r.trios.total}trincas`);
  }
  console.log('bot — jogos por combinação:', JSON.stringify(byCombo));
});

test('contra bot: vitória clássica exige 3 trincas ou a de 7; picante, conectadas ou a de 7', { timeout: 120000 }, async () => {
  const [classic, spicy] = await Promise.all([
    playBotGame({ format: '1v1', ruleMode: 'classic', seed: 31 }),
    playBotGame({ format: '1v1', ruleMode: 'spicy', seed: 32 }),
  ]);
  assertGameFinished(classic, 'bot classic seed 31');
  assertGameFinished(spicy, 'bot spicy seed 32');
  const cWin = Math.max(...classic.trios.counts);
  assert.ok(cWin === 3 || classic.trios.brackets.includes(7), `clássico: ${JSON.stringify(classic.trios)}`);
  const sBrackets = spicy.trios.brackets;
  const connected = sBrackets.some((a, i) => sBrackets.some((b, j) => i !== j && Math.abs(a - b) === 7));
  assert.ok(connected || sBrackets.includes(7), `picante: ${JSON.stringify(spicy.trios)}`);
});

test('passar o celular: partida 1v1 completa, com troca de vez e tela de privacidade', { timeout: 120000 }, async () => {
  const r = await playPassGame({ format: '1v1', ruleMode: 'classic', seed: 41 });
  assertGameFinished(r, 'pass 1v1 classic seed 41');
});

test('passar o celular: partida 2v2 completa', { timeout: 120000 }, async () => {
  const r = await playPassGame({ format: '2v2', ruleMode: 'classic', seed: 42 });
  assertGameFinished(r, 'pass 2v2 classic seed 42');
});

// Regras da trinca, jogadas pelo DOM real (modo bots, um cliente).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createClient, pump, pumpUntil, isMyTurn, isGameOver, turnSlots,
  scoreTrios, visibleState, TestPlayer, setLobby, playBotGame, ownHandNums,
} from './helpers.mjs';

async function startBotGame({ format = '1v1', ruleMode = 'classic', seed = 1 } = {}) {
  const client = createClient({ name: 'Teste', seed, transport: 'real' });
  const clients = [client];
  setLobby(client, { format, ruleMode, squad: 'bots' });
  client.click('#btn-start-match');
  await pump(clients, { maxRounds: 100 });
  assert.ok(!client.document.getElementById('game-screen').classList.contains('hidden'), 'a mesa tem que aparecer');
  return { client, clients };
}

test('mão: só as pontas MENOR/MAIOR são clicáveis; as cartas do meio não', async () => {
  const { client, clients } = await startBotGame({ seed: 3 });
  try {
    assert.ok(isMyTurn(client), 'tem que ser a vez do jogador');
    const handBtns = [...client.document.querySelectorAll('#local-hand-container button[data-action="hand-edge"]')];
    assert.equal(handBtns.length, 2, 'só MENOR e MAIOR têm data-action');
    assert.deepEqual(handBtns.map((b) => b.dataset.edge).sort(), ['max', 'min']);
    const middle = [...client.document.querySelectorAll('#local-hand-container button')].filter((b) => !b.dataset.action);
    assert.ok(middle.length >= 1, 'as cartas do meio existem mas não são clicáveis');
    for (const b of middle) assert.ok(b.disabled, 'carta do meio tem que estar desabilitada');
    // Oponente também só tem MENOR/MAIOR.
    const oppBtns = [...client.document.querySelectorAll('#opponents-row button[data-action="hand-edge"]')];
    assert.equal(oppBtns.length, 2);
  } finally {
    client.close();
  }
});

test('par + carta diferente: as cartas voltam e a vez passa, sem contar trinca', async () => {
  const { client, clients } = await startBotGame({ seed: 5 });
  try {
    const player = new TestPlayer(client, 99);
    const handBefore = ownHandNums(client).length;
    assert.equal(handBefore, 10, '1v1: 10 cartas na mão');

    // 1ª carta: uma da mesa (número anotado).
    const tableBtn = client.document.querySelector('#center-table-grid button[data-action="table-card"]');
    tableBtn.click();
    await pump(clients, { maxRounds: 20, onStep: () => player.observe() });
    const first = turnSlots(client)[0];
    assert.ok(Number.isFinite(first), 'a 1ª carta tem que aparecer nos slots');

    // 2ª carta: uma ponta da própria mão com número diferente do da 1ª.
    const own = ownHandNums(client);
    const edge = own[0] !== first ? 'min' : 'max';
    assert.notEqual(edge === 'min' ? own[0] : own[own.length - 1], first, 'precisa de uma ponta diferente para forçar o erro');
    client.click(`#local-hand-container button[data-action="hand-edge"][data-edge="${edge}"]`);
    // Espera só até a vez passar para o bot (não até o bot terminar o turno
    // e devolver a vez — aí o jogador já estaria de novo na vez).
    const passed = await pumpUntil(clients, () => !isMyTurn(client) && client.text('turn-banner-title').includes('Bot'), { maxRounds: 200, onStep: () => player.observe() });
    assert.ok(passed.ok, 'a vez tinha que passar para o bot depois do erro');

    assert.equal(scoreTrios(client).total, 0, 'erro não pode contar trinca');
    assert.deepEqual(turnSlots(client), [], 'os slots têm que esvaziar depois da resolução');
    // A carta da mesa virou para baixo de novo e a mão voltou ao tamanho inicial.
    assert.equal(ownHandNums(client).length, handBefore, 'a carta da mão tem que voltar');
    assert.ok(visibleState(client).table.filter((s) => s.startsWith('revealed:')).length === 0, 'nenhuma carta da mesa pode ficar revelada');
  } finally {
    client.close();
  }
});

test('trinca: 3 iguais no mesmo turno contam exatamente 1 trinca e as cartas somem', async () => {
  // Quem faz a trinca pode ser o jogador ou o bot (o bot é forte e pode
  // vencer antes do jogador) — o que importa é a contagem: cada trinca
  // soma exatamente 1 no placar e as cartas saem do jogo.
  const { client, clients } = await startBotGame({ seed: 11 });
  try {
    const player = new TestPlayer(client, 111);
    let checked = false;
    for (let turn = 0; turn < 60 && !isGameOver(client) && !checked; turn++) {
      await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
      if (isGameOver(client)) break;
      const beforeTotal = scoreTrios(client).total;
      const beforeRemoved = visibleState(client).table.filter((s) => s === 'removed').length;
      if (!isMyTurn(client)) continue;
      await player.playTurn({ clients });
      await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
      const afterTotal = scoreTrios(client).total;
      const afterRemoved = visibleState(client).table.filter((s) => s === 'removed').length;
      if (afterTotal > beforeTotal) {
        checked = true;
        assert.equal(afterTotal, beforeTotal + 1, 'cada trinca tem que somar exatamente 1');
        assert.ok(afterRemoved >= beforeRemoved, 'as cartas da mesa da trinca têm que sumir');
      }
    }
    assert.ok(checked, 'tinha que ter acontecido ao menos uma trinca em 60 turnos (seed 11)');
  } finally {
    client.close();
  }
});

test('vitória clássica: o jogo termina com 3 trincas ou com a trinca de 7', async () => {
  const r = await playBotGame({ format: '1v1', ruleMode: 'classic', seed: 21 });
  assert.ok(r.finished, `o jogo tinha que terminar (seed 21): ${JSON.stringify(r.stuck)}`);
  assert.ok(!r.stuck, `o jogo não podia travar: ${JSON.stringify(r.stuck)}`);
  const win = r.trios.brackets;
  const winnerCount = Math.max(...r.trios.counts);
  assert.ok(winnerCount === 3 || win.includes(7), `vitória clássica exige 3 trincas ou a de 7, placar ${JSON.stringify(r.trios)}`);
  assert.match(r.winner.reason, /Clássico|TRINCA DE 7/);
});

test('vitória picante: o jogo termina com 2 trincas conectadas (diferença 7) ou com a trinca de 7', async () => {
  const r = await playBotGame({ format: '1v1', ruleMode: 'spicy', seed: 22 });
  assert.ok(r.finished, `o jogo tinha que terminar (seed 22): ${JSON.stringify(r.stuck)}`);
  assert.ok(!r.stuck, `o jogo não podia travar: ${JSON.stringify(r.stuck)}`);
  const brackets = r.trios.brackets;
  const connected = brackets.some((a, i) => brackets.some((b, j) => i !== j && Math.abs(a - b) === 7));
  assert.ok(connected || brackets.includes(7), `vitória picante exige trincas conectadas ou a de 7, placar ${JSON.stringify(r.trios)}`);
});

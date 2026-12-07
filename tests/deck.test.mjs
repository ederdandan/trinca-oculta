// Baralho e ordenação — testam o CÓDIGO REAL de js/app.js.
// buildShuffledDeck / sortHandAscending são extraídas do texto exato do
// arquivo (ver extractFunction em helpers.mjs): nada aqui é uma réplica
// reescrita à mão.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, mulberry32 } from './helpers.mjs';

test('baralho: 36 cartas, números 1–12 com exatamente 3 cópias cada', () => {
  const buildShuffledDeck = extractFunction('buildShuffledDeck');
  for (let seed = 1; seed <= 200; seed++) {
    const saved = Math.random;
    Math.random = mulberry32(seed);
    try {
      const deck = buildShuffledDeck();
      assert.equal(deck.length, 36, `seed ${seed}: o baralho tem que ter 36 cartas`);
      const counts = {};
      const ids = new Set();
      for (const c of deck) {
        counts[c.num] = (counts[c.num] || 0) + 1;
        ids.add(c.id);
      }
      assert.equal(ids.size, 36, `seed ${seed}: os ids têm que ser únicos`);
      for (let n = 1; n <= 12; n++) {
        assert.equal(counts[n], 3, `seed ${seed}: o número ${n} tem que ter 3 cópias, tem ${counts[n]}`);
      }
    } finally {
      Math.random = saved;
    }
  }
});

test('baralho: o embaralhamento varia com a semente (não é sempre o mesmo)', () => {
  const buildShuffledDeck = extractFunction('buildShuffledDeck');
  const seen = new Set();
  for (let seed = 1; seed <= 20; seed++) {
    const saved = Math.random;
    Math.random = mulberry32(seed);
    try {
      seen.add(buildShuffledDeck().map((c) => c.num).join(','));
    } finally {
      Math.random = saved;
    }
  }
  assert.ok(seen.size > 15, `só ${seen.size} baralhos distintos em 20 sementes`);
});

test('mão: sortHandAscending ordena por número e desempata por id', () => {
  const sortHandAscending = extractFunction('sortHandAscending');
  const hand = [
    { id: 5, num: 7 }, { id: 2, num: 3 }, { id: 9, num: 3 },
    { id: 1, num: 12 }, { id: 4, num: 1 },
  ];
  sortHandAscending(hand);
  assert.deepEqual(hand.map((c) => c.num), [1, 3, 3, 7, 12]);
  assert.deepEqual(hand.map((c) => c.id), [4, 2, 9, 5, 1]);
});

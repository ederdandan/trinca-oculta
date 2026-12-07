// Testes da correção de ressincronização online (§6b) do Trinca Oculta.
//
// Rodam o CÓDIGO REAL (js/app.js + index.html) em dois clientes jsdom,
// transporte 'fake' (FakeBroadcastChannel controlável) — só o TRANSPORTE
// é simulado; sendNet, handleNetworkMessage, buildGuestSnapshot,
// applySnapshot, netIdentity e o protocolo de ressincronização continuam
// sendo o código real do jogo.
//
// Cobre o que online.test.mjs não cobre:
//  (c) anfitrião que recarrega: o convidado reconhece o novo
//      HOST_WELCOME/STATE (id estável do anfitrião + id do convidado
//      salvo junto com a partida) e a partida continua sem takeover.
//  (e) regressão com o tempo de turno DESLIGADO (Off): STATE perdido na
//      troca de vez se recupera sozinho pelo heartbeat — o timer de 20s
//      NÃO é o paliativo.
//  (f) partida online completa 1v1 clássico com trincas dos dois lados e
//      placares iguais (regressão).
//
// PeerJS NÃO é testado aqui (window.Peer fica undefined): o online coberto
// é o caminho BroadcastChannel (duas abas do mesmo navegador). O caminho
// PeerJS (dois aparelhos) NÃO é coberto — ver tests/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FakeHub, createClient, setupOnlinePair, startOnlineMatch,
  driveOnlineGame, playOnlineGame, pump, isMyTurn, isGameOver, scoreTrios,
  visibleState, compareVisibleStates, sleep, TestPlayer, reloadClient,
} from './helpers.mjs';

const inGame = (c) => !c.document.getElementById('game-screen').classList.contains('hidden');

/** Joga o turno de quem estiver com a vez (anfitrião ou convidado). */
async function playWhoeverTurn(pair) {
  const { host, guest, clients, pumpFn, hostPlayer, guestPlayer } = pair;
  await pump(clients, { maxRounds: 200, onStep: () => { hostPlayer.observe(); guestPlayer.observe(); } });
  if (isGameOver(host)) return { who: null, res: 'gameover' };
  for (const [player, who] of [[hostPlayer, 'host'], [guestPlayer, 'guest']]) {
    if (!isMyTurn(player.client)) continue;
    const res = await player.playTurn(pumpFn);
    await pump(clients, { maxRounds: 200, onStep: () => { hostPlayer.observe(); guestPlayer.observe(); } });
    return { who, res };
  }
  return { who: null, res: 'no-actor' };
}

/* ------------------------------------------------------------------ */
/* (c) Anfitrião recarrega — o convidado reconhece quem voltou         */
/* ------------------------------------------------------------------ */
test('online (fake): ANFITRIÃO recarrega — o convidado reconhece o retorno e a partida continua, sem takeover', async () => {
  // Antes da correção (§6b) o convidado guardava o instanceId antigo do
  // anfitrião e descartava HOST_WELCOME/STATE do anfitrião recarregado.
  // Agora o id do anfitrião é estável por sala (netIdentity) e o id do
  // convidado fica salvo junto com a partida, então os dois lados se
  // reconhecem depois do recarregamento.
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 95, transport: 'fake', hub });
  let novoAnfitriao = null;
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    await playWhoeverTurn(pair);
    await playWhoeverTurn(pair);
    assert.equal(inGame(host), true);
    assert.equal(inGame(guest), true);

    // Recarregar o anfitrião: a aba antiga fecha (canal falso sai do hub)
    // e a nova abre com o MESMO localStorage — inclusive a partida salva
    // (com o id do convidado) e os ids de rede por sala.
    const novoHost = reloadClient(host, { name: 'Anfitriao', seed: 996, transport: 'fake', hub });
    novoAnfitriao = novoHost;
    host.close(); // aba antiga fechada
    // "Continuar partida": o anfitrião volta como anfitrião da MESMA sala.
    novoHost.click('#btn-continue-match');
    const allClients = [novoHost, guest];
    await pump(allClients, { maxRounds: 200 });
    assert.equal(inGame(novoHost), true, 'o anfitrião recarregado tinha que voltar para a partida');
    assert.equal(inGame(guest), true, 'o convidado continua na partida');
    assert.equal(guest.text('room-status-pill').includes('Conectado'), true, 'o convidado continua "Conectado" ao anfitrião que voltou');
    assert.deepEqual(compareVisibleStates(novoHost, guest), [], 'depois do retorno do anfitrião os lados tinham que estar sincronizados');
    assert.ok(!guest.document.getElementById('toast-container').textContent.includes('Bot assumiu'),
      'o convidado não podia ter virado anfitrião com bot no lugar do anfitrião original');
    console.log('  anfitrião recarregou e voltou à mesma sala; convidado reconheceu e continuou');
    // A partida continua com o anfitrião recarregado.
    const novoHostPlayer = new TestPlayer(novoHost, 95 + 7);
    pair.host = novoHost;
    pair.clients = allClients;
    pair.pumpFn.clients = allClients;
    pair.hostPlayer = novoHostPlayer;
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'depois do retorno do anfitrião a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
  } finally {
    pair.host.close();
    pair.guest.close();
    if (novoAnfitriao) novoAnfitriao.close();
  }
});

/* ------------------------------------------------------------------ */
/* (e) Timer Off: o heartbeat recupera o STATE perdido sozinho          */
/* ------------------------------------------------------------------ */
test('online (fake): tempo de turno DESLIGADO — STATE perdido na troca de vez se recupera sozinho', async () => {
  // Prova que o timer de 20s NÃO é o paliativo da ressincronização: com o
  // tempo em Off, só o heartbeat (5s) + pedido de STATE recuperam a perda.
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 75, transport: 'fake', hub });
  try {
    // Desliga o tempo de turno no lobby do anfitrião antes de iniciar.
    pair.host.click('[data-turn-time-btn="0"]');
    await pump(pair.clients, { maxRounds: 100 });
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    const observeAll = () => { pair.hostPlayer.observe(); pair.guestPlayer.observe(); };
    let armed = false;
    for (let turn = 0; turn < 10 && !isGameOver(host); turn++) {
      await pump(clients, { maxRounds: 200, onStep: observeAll });
      if (isGameOver(host)) break;
      const [player, who] = isMyTurn(host) ? [pair.hostPlayer, 'host'] : [pair.guestPlayer, 'guest'];
      const res = await player.playTurn(pair.pumpFn);
      if (who !== 'host' || !['miss', 'trio'].includes(res) || isGameOver(host)) {
        await pump(clients, { maxRounds: 200, onStep: observeAll });
        continue;
      }
      hub.dropWhen((m) => m?.type === 'STATE' && m.snapshot?.phase === 'playing'
        && m.snapshot?.currentTurn === 1 && m.snapshot?.turnReveals?.length === 0, 1);
      armed = true;
      await pump(clients, { maxRounds: 200, onStep: observeAll });
      break;
    }
    assert.ok(armed, 'não houve um turno do anfitrião que avançasse a vez em 10 turnos (seed 75)');
    assert.equal(hub.dropped.length, 1, 'o STATE da troca de vez tinha que ter sido descartado');
    assert.ok(compareVisibleStates(host, guest).length > 0, 'os lados tinham que estar divergentes logo após a perda');
    // Sem timer para expirar: só o heartbeat / pedido de STATE recupera.
    await sleep(6500);
    await pump(clients, { maxRounds: 300, onStep: observeAll });
    assert.deepEqual(compareVisibleStates(host, guest), [], 'com o tempo em Off, o convidado tinha que se recuperar sozinho pelo heartbeat');
    assert.equal(isMyTurn(guest), true, 'depois da recuperação tinha que ser a vez do convidado');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
    console.log('  com tempo Off, STATE perdido se recuperou sozinho pelo heartbeat');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

/* ------------------------------------------------------------------ */
/* (f) Regressão: partida online completa, trincas dos dois lados       */
/* ------------------------------------------------------------------ */
test('online (fake): partida completa 1v1 clássico termina com trincas dos dois lados e placares iguais', async () => {
  const r = await playOnlineGame({ format: '1v1', ruleMode: 'classic', seed: 96, transport: 'fake', hub: new FakeHub() });
  assert.equal(r.finished, true, 'a partida tinha que terminar');
  assert.equal(r.guestFinished, true, 'o convidado também tinha que ver o fim');
  assert.equal(r.stuck, null, `travou: ${JSON.stringify(r.stuck)}`);
  assert.deepEqual(r.syncDiffs, [], `divergências: ${JSON.stringify(r.syncDiffs)}`);
  assert.ok(r.triosByRole.host >= 1, `o anfitrião tinha que ter feito ao menos uma trinca: ${JSON.stringify(r.triosByRole)}`);
  assert.ok(r.triosByRole.guest >= 1, `o convidado tinha que ter feito ao menos uma trinca: ${JSON.stringify(r.triosByRole)}`);
  assert.deepEqual(r.hostTrios.brackets.sort(), r.guestTrios.brackets.sort(), 'os placares dos dois lados têm que ser iguais');
  assert.deepEqual(r.hostErrors, [], `erros JS no anfitrião: ${r.hostErrors}`);
  assert.deepEqual(r.guestErrors, [], `erros JS no convidado: ${r.guestErrors}`);
  console.log(`  1v1 clássico seed 96: fim em ${r.turns} turnos, trincas host=${r.triosByRole.host} convidado=${r.triosByRole.guest}`);
});

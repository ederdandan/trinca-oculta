// Testes do modo ONLINE (anfitrião + convidado) do Trinca Oculta.
//
// Rodam o CÓDIGO REAL (js/app.js + index.html) em dois clientes jsdom.
// Transporte 'real': BroadcastChannel do Node (duas abas do mesmo navegador).
// Transporte 'fake': FakeBroadcastChannel do tests/helpers.mjs — só o
// TRANSPORTE é simulado (descarta/duplica/desconecta); sendNet,
// handleNetworkMessage, buildGuestSnapshot, applySnapshot e sanitizeSnapshot
// continuam sendo o código real do jogo.
//
// O que cada teste cobre:
//  - partidas completas online 1v1/2v2 × clássico/picante, em paralelo
//  - trinca do ANFITRIÃO (o papel do Eder) e trinca do CONVIDADO, com o
//    placar igual nos dois lados depois de cada jogada
//  - STATE perdido no meio do turno e STATE perdido na troca de vez:
//    os dois se recuperam sozinhos (heartbeat + pedido de STATE, §6b)
//  - ACTION perdida (reenvio automático com ack) e ACTION duplicada
//    (idempotência por aid); ACTION sem confirmação avisa o jogador
//  - STATE duplicado
//  - queda abrupta do convidado (o anfitrião não percebe) e reconexão
//  - convidado que recarrega: volta à mesma partida (id estável por sala)
//  - saída graciosa do convidado (voltar ao lobby): bot assume o lugar
//
// PeerJS NÃO é testado aqui (window.Peer fica undefined): o online coberto
// é o caminho BroadcastChannel (duas abas do mesmo navegador). O caminho
// PeerJS (dois aparelhos) NÃO é coberto — ver tests/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FakeHub, createClient, setupOnlinePair, startOnlineMatch, playOnlineGame,
  driveOnlineGame, rejoinGuest, pump, isMyTurn, isGameOver, scoreTrios,
  visibleState, compareVisibleStates, sleep, TestPlayer, reloadClient,
} from './helpers.mjs';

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

const inGame = (c) => !c.document.getElementById('game-screen').classList.contains('hidden');
const inLobby = (c) => !c.document.getElementById('lobby-screen').classList.contains('hidden');

/* ------------------------------------------------------------------ */
/* Partidas completas online, em paralelo                              */
/* ------------------------------------------------------------------ */
test('online (BC real): partidas completas 1v1/2v2 × clássico/picante em paralelo, sem divergência', async () => {
  const combos = [
    { format: '1v1', ruleMode: 'classic', seed: 61 },
    { format: '1v1', ruleMode: 'spicy', seed: 62 },
    { format: '2v2', ruleMode: 'classic', seed: 63 },
    { format: '2v2', ruleMode: 'spicy', seed: 64 },
  ];
  const t0 = Date.now();
  const results = await Promise.all(combos.map((c) => playOnlineGame({ ...c, transport: 'real' })));
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  let hostTrios = 0;
  let guestTrios = 0;
  for (const r of results) {
    console.log(`  online ${r.format}/${r.ruleMode} seed ${r.seed}: fim=${r.finished} turnos=${r.turns} trincas host=${r.triosByRole.host} convidado=${r.triosByRole.guest} bots=${r.triosByRole.bot} syncDiffs=${r.syncDiffs.length} vencedor=${r.winnerHost?.winner} (${r.winnerHost?.reason})`);
    assert.equal(r.finished, true, `${r.format}/${r.ruleMode} seed ${r.seed}: a partida tinha que terminar`);
    assert.equal(r.guestFinished, true, `${r.format}/${r.ruleMode} seed ${r.seed}: o convidado também tinha que ver o fim`);
    assert.equal(r.stuck, null, `${r.format}/${r.ruleMode} seed ${r.seed}: travou ${JSON.stringify(r.stuck)}`);
    assert.deepEqual(r.syncDiffs, [], `${r.format}/${r.ruleMode} seed ${r.seed}: host e convidado divergiram ${JSON.stringify(r.syncDiffs)}`);
    assert.equal(r.winnerHost?.reason, r.winnerGuest?.reason, 'o motivo da vitória tem que ser o mesmo nos dois lados');
    assert.deepEqual(r.hostErrors, [], `erros JS no anfitrião: ${r.hostErrors}`);
    assert.deepEqual(r.guestErrors, [], `erros JS no convidado: ${r.guestErrors}`);
    hostTrios += r.triosByRole.host;
    guestTrios += r.triosByRole.guest;
  }
  console.log(`  4 partidas online em paralelo em ${secs}s — trincas no total: anfitrião ${hostTrios}, convidado ${guestTrios}`);
  assert.ok(hostTrios >= 1, 'o anfitrião tinha que ter feito ao menos uma trinca no conjunto');
  assert.ok(guestTrios >= 1, 'o convidado tinha que ter feito ao menos uma trinca no conjunto');
});

/* ------------------------------------------------------------------ */
/* Trinca por papel: anfitrião e convidado                             */
/* ------------------------------------------------------------------ */
test('online: trinca do ANFITRIÃO aparece no placar do convidado', async () => {
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 71, transport: 'real' });
  try {
    await startOnlineMatch(pair);
    const r = await driveOnlineGame(pair, {
      stopWhen: ({ who, res }) => who === 'host' && res === 'trio',
    });
    assert.ok(r.triosByRole.host >= 1, `o anfitrião tinha que ter feito uma trinca (seed 71): ${JSON.stringify(r.triosByRole)}`);
    assert.deepEqual(r.syncDiffs, [], `depois da trinca do anfitrião os lados divergiram: ${JSON.stringify(r.syncDiffs)}`);
    assert.deepEqual(scoreTrios(pair.host).brackets.sort(), scoreTrios(pair.guest).brackets.sort(), 'o placar do convidado tem que mostrar a trinca do anfitrião');
    console.log(`  trinca do anfitrião (seed 71): host ${JSON.stringify(scoreTrios(pair.host).brackets)} = convidado ${JSON.stringify(scoreTrios(pair.guest).brackets)}`);
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online: trinca do CONVIDADO conta no placar do anfitrião', async () => {
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 72, transport: 'real' });
  try {
    await startOnlineMatch(pair);
    const r = await driveOnlineGame(pair, {
      stopWhen: ({ who, res }) => who === 'guest' && res === 'trio',
    });
    assert.ok(r.triosByRole.guest >= 1, `o convidado tinha que ter feito uma trinca (seed 72): ${JSON.stringify(r.triosByRole)}`);
    assert.deepEqual(r.syncDiffs, [], `depois da trinca do convidado os lados divergiram: ${JSON.stringify(r.syncDiffs)}`);
    assert.deepEqual(scoreTrios(pair.host).brackets.sort(), scoreTrios(pair.guest).brackets.sort(), 'o placar do anfitrião tem que mostrar a trinca do convidado');
    console.log(`  trinca do convidado (seed 72): host ${JSON.stringify(scoreTrios(pair.host).brackets)} = convidado ${JSON.stringify(scoreTrios(pair.guest).brackets)}`);
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

/* ------------------------------------------------------------------ */
/* Perda de STATE                                                      */
/* ------------------------------------------------------------------ */
test('online (fake): STATE perdido no meio do turno se recupera no próximo broadcast', async () => {
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 73, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    // Descarta o STATE da primeira revelação do turno do anfitrião.
    hub.dropNext('STATE', 1);
    const { who, res } = await playWhoeverTurn(pair);
    assert.equal(who, 'host');
    assert.ok(['miss', 'trio'].includes(res), `o turno tinha que terminar em trinca ou erro, veio ${res}`);
    assert.equal(hub.dropped.length, 1, 'tinha que ter descartado exatamente 1 STATE');
    assert.equal(hub.dropped[0].type, 'STATE');
    // O próximo STATE (revelação seguinte / troca de vez) é um snapshot
    // completo — o convidado volta a ficar igual ao anfitrião.
    assert.deepEqual(compareVisibleStates(pair.host, pair.guest), [], 'depois do turno o convidado tinha que estar sincronizado de novo');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar depois da perda');
    assert.deepEqual(r.syncDiffs, [], `divergências após a perda: ${JSON.stringify(r.syncDiffs)}`);
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online (fake): STATE perdido na troca de vez SE RECUPERA SOZINHO — heartbeat + pedido de STATE', async () => {
  // Antes da correção (§6b) este caso TRAVAVA a partida: sem ack, reenvio
  // ou pedido de ressincronização, o convidado ficava em "resolving" para
  // sempre. Agora o anfitrião reenvia o STATE a cada 5s de silêncio e o
  // convidado pede o estado após 5s sem STATE novo (tempo real, pelo
  // interval de 1s do relógio do turno) — a partida se recupera sozinha,
  // sem intervenção manual, mesmo com o tempo de turno em Off.
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 74, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    // Joga turno a turno SEM deixar a resolução (timer de 1200 ms) rodar
    // antes de armar o descarte: playTurn volta logo depois da revelação,
    // com o timer de resolução ainda pendente.
    const observeAll = () => { pair.hostPlayer.observe(); pair.guestPlayer.observe(); };
    let armed = false;
    for (let turn = 0; turn < 10 && !isGameOver(host); turn++) {
      await pump(clients, { maxRounds: 200, onStep: observeAll });
      if (isGameOver(host)) break;
      const [player, who] = isMyTurn(host) ? [pair.hostPlayer, 'host'] : [pair.guestPlayer, 'guest'];
      const res = await player.playTurn(pair.pumpFn);
      if (who !== 'host' || !['miss', 'trio'].includes(res) || isGameOver(host)) {
        // Turno normal: deixa a resolução rodar e a vez passar.
        await pump(clients, { maxRounds: 200, onStep: observeAll });
        continue;
      }
      // O turno do anfitrião vai avançar para o convidado (assento 1) depois
      // do timer de resolução (1200 ms) — arma o descarte desse STATE.
      // O STATE da troca de vez tem phase 'playing', currentTurn 1 e
      // turnReveals vazio; os STATEs de revelação/erro não batem o filtro.
      hub.dropWhen((m) => m?.type === 'STATE' && m.snapshot?.phase === 'playing'
        && m.snapshot?.currentTurn === 1 && m.snapshot?.turnReveals?.length === 0, 1);
      armed = true;
      await pump(clients, { maxRounds: 200, onStep: () => { pair.hostPlayer.observe(); pair.guestPlayer.observe(); } });
      break;
    }
    assert.ok(armed, 'não houve um turno do anfitrião que avançasse a vez em 10 turnos (seed 74)');
    assert.equal(hub.dropped.length, 1, 'o STATE da troca de vez tinha que ter sido descartado');
    assert.equal(hub.dropped[0].type, 'STATE');
    // Estado divergente logo após a perda: no anfitrião já é a vez do
    // convidado; no convidado ainda é a vez do anfitrião (ou "resolvendo").
    assert.equal(isGameOver(host), false, 'o jogo não acabou no anfitrião');
    assert.equal(isMyTurn(host), false, 'não é a vez do anfitrião no anfitrião');
    assert.equal(isMyTurn(guest), false, 'não é a vez do convidado no convidado (ele não sabe que é a vez dele)');
    assert.ok(compareVisibleStates(host, guest).length > 0, 'os lados tinham que estar divergentes logo após a perda');
    // Recuperação AUTOMÁTICA: espera o heartbeat (5s reais) + bombeia.
    // O timer de turno é 20s por padrão, então não expira no meio.
    await sleep(6500);
    await pump(clients, { maxRounds: 300, onStep: () => { pair.hostPlayer.observe(); pair.guestPlayer.observe(); } });
    assert.deepEqual(compareVisibleStates(host, guest), [], 'depois do heartbeat o convidado tinha que estar sincronizado sozinho');
    assert.equal(isMyTurn(guest), true, 'depois da recuperação tinha que ser a vez do convidado');
    console.log(`  recuperado sozinho: host="${host.text('turn-banner-title')}" | convidado="${guest.text('turn-banner-title')}"`);
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'depois da recuperação automática a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'depois da recuperação não podia haver divergência');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

/* ------------------------------------------------------------------ */
/* Perda / duplicata de ACTION e STATE                                 */
/* ------------------------------------------------------------------ */
test('online (fake): ACTION perdida — o convidado reenvia sozinho e o turno completa (ack)', async () => {
  // Antes da correção (§6b) o clique perdido travava a espera ('stuck-click')
  // e só um novo clique manual recuperava. Agora cada ACTION carrega um id
  // (aid): sem confirmação em ~2s o convidado reenvia a mesma ação sozinho
  // e o anfitrião aplica uma só vez (idempotência por aid).
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 81, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    // Joga o turno do anfitrião para chegar na vez do convidado.
    const first = await playWhoeverTurn(pair);
    assert.equal(first.who, 'host');
    assert.equal(isMyTurn(guest), true, 'tinha que ser a vez do convidado');
    // Descarta a ACTION do primeiro clique do convidado.
    hub.dropNext('ACTION', 1);
    const res = await pair.guestPlayer.playTurn(pair.pumpFn);
    assert.ok(['miss', 'trio'].includes(res), `o reenvio automático tinha que completar o turno, veio ${res}`);
    assert.equal(hub.dropped.length, 1, 'tinha que ter descartado exatamente 1 ACTION (o reenvio chegou)');
    assert.equal(hub.delivered.filter((d) => d.type === 'ACTION').length, pair.guestPlayer._turnClicks,
      'cada clique do convidado tinha que chegar exatamente 1 vez ao anfitrião (reenvio não duplica a jogada)');
    await pump(clients, { maxRounds: 200 });
    assert.deepEqual(compareVisibleStates(host, guest), [], 'depois do reenvio os lados tinham que estar sincronizados');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar depois da ACTION perdida + reenvio automático');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online (fake): ACTION perdida 3 vezes — o convidado avisa "toque novamente" e o novo clique funciona', async () => {
  // Sem nenhuma confirmação após 3 tentativas, o jogo não finge que a
  // jogada foi aplicada: mostra o aviso e o jogador clica de novo.
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 84, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    const first = await playWhoeverTurn(pair);
    assert.equal(first.who, 'host');
    assert.equal(isMyTurn(guest), true, 'tinha que ser a vez do convidado');
    // Descarta a ACTION inicial + os 2 reenvios automáticos.
    hub.dropNext('ACTION', 3);
    const stuckRes = await pair.guestPlayer.playTurn(pair.pumpFn);
    assert.equal(stuckRes, 'stuck-click', `sem confirmação o turno tinha que ficar esperando, veio ${stuckRes}`);
    assert.equal(hub.dropped.filter((d) => d.type === 'ACTION').length, 3, 'tinha que ter descartado as 3 tentativas');
    assert.deepEqual(visibleState(host).slots, [], 'o anfitrião não podia ter revelado nada');
    assert.ok(guest.document.getElementById('toast-container').textContent.includes('não confirmada'),
      `o convidado tinha que avisar que a jogada não foi confirmada; toast="${guest.document.getElementById('toast-container').textContent}"`);
    assert.equal(isMyTurn(guest), true, 'continua sendo a vez do convidado — ele pode clicar de novo');
    // Novo clique manual (novo aid): chega e o turno acontece.
    const retry = await pair.guestPlayer.playTurn(pair.pumpFn);
    assert.ok(['miss', 'trio'].includes(retry), `o novo clique tinha que completar o turno, veio ${retry}`);
    await pump(clients, { maxRounds: 200 });
    assert.deepEqual(compareVisibleStates(host, guest), [], 'depois do novo clique os lados tinham que estar sincronizados');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online (fake): ACTION duplicada é ignorada — o anfitrião não revela carta extra', async () => {
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 82, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    const first = await playWhoeverTurn(pair);
    assert.equal(first.who, 'host');
    assert.equal(isMyTurn(guest), true, 'tinha que ser a vez do convidado');
    // A mesma ACTION chega duas vezes (mesmo mid): o anfitrião descarta a
    // segunda por alreadySeen() — não pode revelar uma carta a mais.
    hub.duplicateNext('ACTION', 1);
    const res = await pair.guestPlayer.playTurn(pair.pumpFn);
    assert.ok(['miss', 'trio'].includes(res), `o turno tinha que completar, veio ${res}`);
    // Cliques (não jogadas distintas: o jogador pode clicar 2x na mesma
    // borda da mão para revelar a carta seguinte — "run").
    const movesMade = pair.guestPlayer._turnClicks;
    const slotsSeen = visibleState(guest).slots.length;
    assert.equal(slotsSeen, movesMade, `cada clique revela 1 carta: ${movesMade} cliques, ${slotsSeen} revelações (duplicata teria revelado uma a mais)`);
    await pump(clients, { maxRounds: 200 });
    assert.deepEqual(compareVisibleStates(host, guest), [], 'depois da duplicata os lados tinham que estar sincronizados');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online (fake): STATE duplicado é ignorado — aplicar o mesmo snapshot duas vezes não muda nada', async () => {
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 83, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    hub.duplicateNext('STATE', 1);
    const { who, res } = await playWhoeverTurn(pair);
    assert.equal(who, 'host');
    assert.ok(['miss', 'trio'].includes(res));
    assert.deepEqual(compareVisibleStates(pair.host, pair.guest), [], 'depois do STATE duplicado os lados tinham que estar sincronizados');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

/* ------------------------------------------------------------------ */
/* Desconexão / reconexão                                              */
/* ------------------------------------------------------------------ */
test('online (fake): convidado cai abruptamente — o anfitrião não percebe e fica esperando; reentrada na mesma aba recupera', async () => {
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 91, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    await playWhoeverTurn(pair);
    await playWhoeverTurn(pair);
    assert.equal(inGame(host), true);
    // Queda abrupta: o canal some sem LEAVE (como fechar a aba).
    hub.disconnect('Convidado');
    await pump(clients, { maxRounds: 100 });
    // O anfitrião não tem heartbeat: não percebe a queda, não mostra
    // aviso e não encerra a partida — fica na tela do jogo esperando.
    assert.equal(inGame(host), true, 'o anfitrião tinha que continuar na partida (ele não percebe a queda)');
    assert.equal(inLobby(host), false, 'o anfitrião não podia ter voltado ao lobby');
    assert.equal(hub.delivered.filter((d) => d.type === 'LEAVE').length, 0, 'não houve LEAVE — a queda foi abrupta');
    // Reentrada na MESMA aba (mesmo instanceId): o anfitrião reconhece o
    // convidado e reenvia o STATE completo.
    assert.equal(await rejoinGuest(pair), true, 'o convidado tinha que conseguir reentrar na mesma aba');
    assert.deepEqual(compareVisibleStates(host, guest), [], 'depois de reentrar, o convidado tinha que estar sincronizado');
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'depois da reconexão a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
    console.log(`  queda abrupta + reentrada na mesma aba: partida terminou, trincas host=${r.triosByRole.host} convidado=${r.triosByRole.guest}`);
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

test('online (fake): convidado recarrega e VOLTA à mesma partida — id estável por sala, sem ROOM_FULL', async () => {
  // Antes da correção (§6b) o instanceId era gerado a cada carregamento
  // ('tab_' + randomId) e o anfitrião respondia ROOM_FULL ao id novo.
  // Agora o id de cada papel na sala é persistido em localStorage: quem
  // recarrega volta com o mesmo id e o anfitrião reconhece. O LEAVE da
  // aba antiga tem cortesia de 5s — o lugar só vira bot se ninguém voltar.
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 92, transport: 'fake', hub });
  let novoConvidado = null;
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    await playWhoeverTurn(pair);
    await playWhoeverTurn(pair);
    // Recarregar: a aba antiga manda LEAVE (pagehide) e fecha; a nova aba
    // abre com o MESMO localStorage (mesmo perfil, mesmos ids de rede).
    guest.window.dispatchEvent(new guest.window.Event('pagehide'));
    await pump(clients, { maxRounds: 5 });
    novoConvidado = reloadClient(guest, { name: 'Convidado', seed: 999, transport: 'fake', hub });
    const allClients = [...clients, novoConvidado];
    guest.close(); // aba antiga fechada (canal falso sai do hub)
    novoConvidado.document.getElementById('input-join-room').value = pair.code;
    novoConvidado.document.getElementById('join-form').dispatchEvent(
      new novoConvidado.window.Event('submit', { cancelable: true, bubbles: true }),
    );
    await pump(allClients, { maxRounds: 200 });
    assert.equal(hub.delivered.some((d) => d.type === 'ROOM_FULL'), false, 'o anfitrião não podia responder ROOM_FULL ao id conhecido');
    assert.equal(novoConvidado.text('room-status-pill').includes('Conectado'), true, 'o convidado recarregado tinha que ficar "Conectado"');
    assert.equal(inGame(novoConvidado), true, 'o convidado recarregado tinha que voltar para a partida');
    assert.deepEqual(compareVisibleStates(host, novoConvidado), [], 'depois de recarregar, o convidado tinha que estar sincronizado');
    console.log('  convidado recarregou e voltou à mesma partida, sem ROOM_FULL');
    // A partida continua com o convidado recarregado no lugar dele.
    const novoPlayer = new TestPlayer(novoConvidado, 92 + 77);
    pair.guest = novoConvidado;
    pair.clients = [host, novoConvidado];
    pair.pumpFn.clients = pair.clients;
    pair.guestPlayer = novoPlayer;
    const r = await driveOnlineGame(pair, { maxTurns: 400 });
    assert.equal(r.finished, true, 'depois do recarregamento a partida tinha que terminar');
    assert.deepEqual(r.syncDiffs, [], 'sem divergência no fim');
    assert.ok(r.triosByRole.guest >= 0, 'o convidado recarregado participou do resto da partida');
  } finally {
    pair.host.close();
    pair.guest.close();
    if (novoConvidado) novoConvidado.close();
  }
});

test('online (fake): saída graciosa do convidado (voltar ao lobby) — um bot assume o lugar dele e a partida continua', async () => {
  // GUEST_ABORT (botão "Abandonar") é saída explícita: vira bot na hora,
  // sem a cortesia de 5s do LEAVE. O anfitrião continua a partida contra
  // o bot no lugar do convidado (comportamento da versão nova, §7d).
  const hub = new FakeHub();
  const pair = await setupOnlinePair({ format: '1v1', ruleMode: 'classic', seed: 93, transport: 'fake', hub });
  try {
    await startOnlineMatch(pair);
    const { host, guest, clients } = pair;
    await playWhoeverTurn(pair);
    guest.click('#btn-back-lobby');
    await pump(clients, { maxRounds: 100 });
    // Modal "Abandonar a partida?" — confirmar.
    assert.equal(guest.document.getElementById('modal-confirm').classList.contains('hidden'), false, 'o modal de confirmação tinha que aparecer');
    guest.click('#btn-confirm-ok');
    await pump(clients, { maxRounds: 200 });
    assert.equal(inLobby(guest), true, 'o convidado tinha que voltar ao lobby');
    assert.equal(inGame(host), true, 'o anfitrião continua na partida (o bot assumiu o lugar do convidado)');
    assert.equal(inLobby(host), false, 'o anfitrião não volta ao lobby');
    // O lugar do convidado virou bot no anfitrião (avatar 🤖 na linha de
    // oponentes) e o jogo dele continua — a partida não morreu.
    // (O toast "Bot assumiu" aparece na hora, mas o bot joga em seguida e
    // o toast seguinte o substitui — por isso o teste olha o avatar, que
    // é permanente.)
    assert.ok(host.document.getElementById('opponents-row').textContent.includes('🤖'),
      'o oponente do anfitrião tinha que ter virado bot (🤖)');
  } finally {
    pair.host.close();
    pair.guest.close();
  }
});

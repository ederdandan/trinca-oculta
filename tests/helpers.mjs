// Helpers de teste do Trinca Oculta — rodam o CÓDIGO REAL (js/app.js + index.html)
// dentro de jsdom, jogando pela interface real (cliques nos botões da mesa e
// das pontas MENOR/MAIOR), como um jogador humano com memória perfeita das
// cartas que já foram reveladas.
//
// Dois transportes online:
//  - 'real': o BroadcastChannel real do Node (dois clientes no mesmo processo,
//    como duas abas do mesmo navegador). É o caminho que o jogo usa entre abas.
//  - 'fake': um FakeBroadcastChannel controlável (mesma API que o jogo usa:
//    new BroadcastChannel(nome), postMessage, onmessage, close). Só o
//    TRANSPORTE é simulado — sendNet/handleNetworkMessage/buildGuestSnapshot/
//    applySnapshot do app.js continuam sendo o código real. O hub permite
//    descartar, duplicar, atrasar e desconectar mensagens, para testar perda
//    de STATE/ACTION e reconexão.
// PeerJS NÃO é carregado nos testes (window.Peer fica undefined, como no jogo
// quando a biblioteca não está disponível): o online aqui é o caminho
// BroadcastChannel, ou seja, duas abas do mesmo navegador. O caminho PeerJS
// (dois aparelhos) NÃO é coberto por estes testes — ver tests/README.md.
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
export const APP_SRC = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** PRNG determinístico (mulberry32) — a semente reproduz o baralho e as
 *  escolhas do jogador de teste. Math.random do cliente é trocado por ele
 *  ANTES de avaliar o app.js, então o embaralhamento do jogo fica
 *  determinístico por semente. */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* FakeBroadcastChannel — hub controlável                               */
/* ------------------------------------------------------------------ */
export class FakeHub {
  constructor() {
    this.channels = new Map(); // nome -> Set<instância>
    this.pending = 0; // entregas agendadas e ainda não executadas
    this.dropped = []; // { type, from, to, reason }
    this.delivered = []; // { type, from, to }
    this.dropRules = []; // [{ type, count }] — descarta as próximas `count`
    this.duplicateRules = []; // [{ type, count }]
    this.delayMs = 0;
  }

  register(name, inst) {
    if (!this.channels.has(name)) this.channels.set(name, new Set());
    this.channels.get(name).add(inst);
  }

  unregister(inst) {
    const set = this.channels.get(inst._name);
    if (set) set.delete(inst);
  }

  isRegistered(inst) {
    return this.channels.get(inst._name)?.has(inst) ?? false;
  }

  dropNext(type, count = 1) { this.dropRules.push({ type, count }); }
  duplicateNext(type, count = 1) { this.duplicateRules.push({ type, count }); }
  /** Descarta as próximas `count` mensagens para as quais pred(msg) for true. */
  dropWhen(pred, count = 1) { this.dropRules.push({ pred, count }); }
  /** Desconecta abruptamente um cliente (fecha o canal sem avisar o outro
   *  lado — como fechar a aba). As mensagens dele passam a sumir. */
  disconnect(owner) {
    for (const set of this.channels.values()) {
      for (const inst of [...set]) if (inst._owner === owner) set.delete(inst);
    }
  }

  deliver(sender, msg) {
    if (!this.isRegistered(sender)) return; // remetente desconectado: some
    const recipients = [...(this.channels.get(sender._name) ?? [])].filter((c) => c !== sender);
    for (const rec of recipients) {
      const type = msg?.type;
      const drop = this.dropRules.find((r) => r.count > 0 && (r.pred ? r.pred(msg) : r.type === type));
      if (drop) {
        drop.count -= 1;
        this.dropped.push({ type, from: sender._owner, to: rec._owner, reason: 'dropNext' });
        continue;
      }
      const dup = this.duplicateRules.find((r) => r.type === type && r.count > 0);
      const times = dup ? 2 : 1;
      if (dup) dup.count -= 1;
      for (let i = 0; i < times; i++) {
        this.pending += 1;
        this.delivered.push({ type, from: sender._owner, to: rec._owner });
        const run = () => {
          this.pending -= 1;
          if (this.isRegistered(rec) && typeof rec.onmessage === 'function') {
            try { rec.onmessage({ data: msg }); } catch { /* o app engole erros de rede */ }
          }
        };
        if (this.delayMs > 0) setTimeout(run, this.delayMs);
        else queueMicrotask(run);
      }
    }
  }
}

/** Devolve uma classe BroadcastChannel ligada a `hub` (e ao dono, p/ logs). */
export function makeFakeBroadcastChannel(hub, owner) {
  return class FakeBroadcastChannel {
    constructor(name) {
      this._name = name;
      this._owner = owner;
      this.onmessage = null;
      hub.register(name, this);
    }

    postMessage(msg) { hub.deliver(this, msg); }

    close() { hub.unregister(this); }
  };
}

/* ------------------------------------------------------------------ */
/* Cliente — uma instância do jogo real dentro de jsdom                 */
/* ------------------------------------------------------------------ */
export function createClient({ name, seed, transport = 'real', hub = null, storage = null }) {
  const dom = new JSDOM(HTML, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  // `storage`: simula RECARREGAR a página no mesmo aparelho — o
  // localStorage (perfis, partida salva, ids de rede por sala) sobrevive;
  // todo o resto (estado em memória, canais) recomeça do zero.
  if (storage) {
    for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  }
  // Canais BroadcastChannel reais precisam ser fechados quando o cliente
  // morre: um canal aberto mantém o processo Node vivo (o runner não sai)
  // E continua ouvindo na sala — como o código da sala vem de Math.random
  // (com semente), um cliente morto numa sala com o mesmo código responderia
  // mensagens de uma partida posterior (cross-talk entre testes).
  const realBcs = [];
  const fakeBcs = [];
  if (transport === 'fake') {
    if (!hub) throw new Error('transporte fake exige um FakeHub');
    const FakeBC = makeFakeBroadcastChannel(hub, name);
    window.BroadcastChannel = class extends FakeBC {
      constructor(chName) { super(chName); fakeBcs.push(this); }
    };
  } else {
    const RealBC = globalThis.BroadcastChannel;
    window.BroadcastChannel = class extends RealBC {
      constructor(chName) { super(chName); realBcs.push(this); }
    };
  }
  window.Math.random = mulberry32(seed);

  // Timers falsos: o jogo agenda bot (750 ms), resolução (1150/1200 ms),
  // join (12000 ms) etc. Avançar o relógio falso só quando o harness manda
  // deixa a partida instantânea — MAS os timers só podem rodar depois de
  // uma pausa real, senão o timeout de join do convidado dispara antes de
  // o HOST_WELCOME chegar via BroadcastChannel (artefato do harness, não
  // do jogo). Ver pump().
  const queue = [];
  let now = 0;
  let nextId = 1;
  window.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextId;
    nextId += 1;
    queue.push({ id, due: now + (ms || 0), fn: () => fn(...args) });
    queue.sort((a, b) => a.due - b.due || a.id - b.id);
    return id;
  };
  window.clearTimeout = (id) => {
    const i = queue.findIndex((t) => t.id === id);
    if (i >= 0) queue.splice(i, 1);
  };

  // Perfis/prefs padrão só quando o storage copiado não trouxe os dele
  // (recarregar mantém o perfil, a partida salva e os ids de rede).
  if (!window.localStorage.getItem('trinca-oculta.profiles.v1')) {
    window.localStorage.setItem('trinca-oculta.profiles.v1', JSON.stringify({
      activeId: 'p1',
      profiles: [{ id: 'p1', name, avatar: { type: 'emoji', value: '🦊' }, stats: { played: 0, wins: 0, losses: 0, draws: 0 }, createdAt: 1 }],
    }));
  }
  if (!window.localStorage.getItem('trinca-oculta.prefs.v1')) {
    window.localStorage.setItem('trinca-oculta.prefs.v1', JSON.stringify({ theme: 'mystic', sound: false }));
  }

  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message || e.error)));
  window.eval(APP_SRC);

  const client = {
    name, dom, window, document: window.document, queue, errors, hub,
    get now() { return now; },
    drainOne() {
      const t = queue.shift();
      if (!t) return false;
      now = t.due;
      try { t.fn(); } catch (e) { errors.push(`timer: ${e.message}`); }
      return true;
    },
    click(sel) {
      const el = this.document.querySelector(sel);
      if (!el) throw new Error(`${name}: elemento não encontrado: ${sel}`);
      el.click();
    },
    text(id) {
      const el = this.document.getElementById(id);
      return el ? el.textContent.trim() : '';
    },
    close() {
      for (const bc of realBcs) { try { bc.close(); } catch { /* ignore */ } }
      // Canais falsos também precisam sair do hub: um cliente "morto"
      // (aba fechada / recarregada) não pode continuar respondendo.
      for (const bc of fakeBcs) { try { if (hub) hub.unregister(bc); } catch { /* ignore */ } }
      try { this.dom.window.close(); } catch { /* ignore */ }
    },
  };
  return client;
}

/**
 * Avança o jogo: dorme primeiro (entrega de BroadcastChannel, real ou fake,
 * é assíncrona) e só depois roda UM timer falso por cliente. `onStep` é
 * chamado a cada rodada (os jogadores observam as cartas reveladas).
 * Termina quando não há mais timers nem entregas pendentes.
 */
export async function pump(clients, { maxRounds = 2000, onStep = null } = {}) {
  for (let r = 0; r < maxRounds; r++) {
    await sleep(3);
    let ran = false;
    for (const c of clients) if (c.drainOne()) ran = true;
    if (onStep) onStep();
    const pending = clients.reduce((n, c) => n + (c.hub ? c.hub.pending : 0), 0);
    if (!ran && pending === 0) {
      await sleep(5);
      let ran2 = false;
      for (const c of clients) if (c.drainOne()) ran2 = true;
      if (onStep) onStep();
      if (!ran2) return { rounds: r + 1, settled: true };
    }
  }
  return { rounds: maxRounds, settled: false };
}

export async function pumpUntil(clients, cond, { maxRounds = 500, onStep = null } = {}) {
  for (let r = 0; r < maxRounds; r++) {
    if (cond()) return { ok: true, rounds: r };
    await pump(clients, { maxRounds: 1, onStep });
  }
  return { ok: cond(), rounds: maxRounds };
}

/* ------------------------------------------------------------------ */
/* Leitura do DOM — o único estado que o teste enxerga é o que um       */
/* jogador real enxerga na tela (nada de estado interno do app.js).    */
/* ------------------------------------------------------------------ */
export function isGameOver(c) {
  return !c.document.getElementById('modal-gameover').classList.contains('hidden');
}
export function isMyTurn(c) {
  const t = c.text('turn-banner-title');
  return t === 'Sua vez de deduzir!' || t.startsWith('Vez de ');
}
export function turnSlots(c) {
  const el = c.document.getElementById('current-turn-slots');
  return [...el.querySelectorAll('span')].map((s) => parseInt(s.textContent, 10)).filter((n) => Number.isFinite(n));
}
export function normScore(c) {
  return c.text('match-scoreboard').replace(/\s+/g, ' ').trim();
}
/** Trincas por jogador/equipe extraídas do placar: [números] e "x/3". */
export function scoreTrios(c) {
  const txt = normScore(c);
  const brackets = [...txt.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
  const counts = [...txt.matchAll(/(\d+)\/3/g)].map((m) => Number(m[1]));
  return { text: txt, brackets, counts, total: brackets.length };
}
export function gameOverInfo(c) {
  if (!isGameOver(c)) return null;
  return {
    winner: c.text('gameover-winner-title'),
    reason: c.text('gameover-reason'),
    summary: c.text('gameover-trios-summary').replace(/\s+/g, ' ').trim(),
  };
}

/** Mesa: por posição, 'hidden' | 'revealed:<n>' | 'removed'. */
export function tableState(c) {
  const grid = c.document.getElementById('center-table-grid');
  return [...grid.children].map((el) => {
    if (el.tagName === 'BUTTON') return 'hidden';
    const num = [...el.querySelectorAll('span')].map((s) => parseInt(s.textContent, 10)).find((n) => Number.isFinite(n));
    if (num !== undefined) return `revealed:${num}`;
    return 'removed';
  });
}

/** Números da própria mão, em ordem (a mão é exibida ordenada). */
export function ownHandNums(c) {
  const handEl = c.document.getElementById('local-hand-container');
  const nums = [];
  for (const btn of handEl.querySelectorAll('button')) {
    const numSpan = [...btn.querySelectorAll('span')].find((s) => /^\d+$/.test(s.textContent.trim()) && s.className.includes('font-black'));
    if (numSpan) nums.push(parseInt(numSpan.textContent, 10));
  }
  return nums;
}

/** Quantidade de cartas por jogador, por nome. O dono é o perfil do cliente;
 *  os demais vêm da linha de oponentes (nome + 🃏N). */
export function handCountsByName(c) {
  const out = {};
  const own = ownHandNums(c).length;
  out[c.name] = own;
  const opp = c.document.getElementById('opponents-row');
  for (const card of opp.children) {
    const txt = card.textContent || '';
    const m = txt.match(/🃏\s*(\d+)/);
    if (!m) continue;
    const nameEl = card.querySelector('.truncate');
    const name = nameEl ? nameEl.textContent.replace(/🤝/g, '').trim() : null;
    if (name) out[name] = Number(m[1]);
  }
  return out;
}

/** Estado visível completo — o que host e convidado devem concordar. */
export function visibleState(c) {
  return {
    score: scoreTrios(c),
    table: tableState(c),
    hands: handCountsByName(c),
    slots: turnSlots(c),
    gameOver: isGameOver(c),
    overInfo: gameOverInfo(c),
    banner: c.text('turn-banner-title'),
  };
}

export function compareVisibleStates(a, b) {
  const diffs = [];
  const sa = visibleState(a);
  const sb = visibleState(b);
  if (JSON.stringify(sa.score.brackets.sort()) !== JSON.stringify(sb.score.brackets.sort())) {
    diffs.push(`placar/trincas: host ${JSON.stringify(sa.score.brackets)} x convidado ${JSON.stringify(sb.score.brackets)}`);
  }
  if (JSON.stringify(sa.score.counts) !== JSON.stringify(sb.score.counts)) {
    diffs.push(`placar contagem: host ${JSON.stringify(sa.score.counts)} x convidado ${JSON.stringify(sb.score.counts)}`);
  }
  if (JSON.stringify(sa.table) !== JSON.stringify(sb.table)) {
    diffs.push(`mesa: host ${JSON.stringify(sa.table)} x convidado ${JSON.stringify(sb.table)}`);
  }
  const names = new Set([...Object.keys(sa.hands), ...Object.keys(sb.hands)]);
  for (const n of names) {
    if (sa.hands[n] !== sb.hands[n]) diffs.push(`mão de ${n}: host ${sa.hands[n]} x convidado ${sb.hands[n]}`);
  }
  if (JSON.stringify(sa.slots) !== JSON.stringify(sb.slots)) {
    diffs.push(`slots do turno: host ${JSON.stringify(sa.slots)} x convidado ${JSON.stringify(sb.slots)}`);
  }
  if (sa.gameOver !== sb.gameOver) diffs.push(`fim de jogo: host ${sa.gameOver} x convidado ${sb.gameOver}`);
  // O titulo do vencedor eh personalizado por visao ("Voce venceu!" para quem
  // ganhou, "<nome> venceu" para quem ve de fora) — comparar motivo + resumo.
  if (sa.gameOver && sb.gameOver && (sa.overInfo.reason !== sb.overInfo.reason || sa.overInfo.summary !== sb.overInfo.summary)) {
    diffs.push(`vencedor: host "${sa.overInfo.winner} / ${sa.overInfo.reason}" x convidado "${sb.overInfo.winner} / ${sb.overInfo.reason}"`);
  }
  return diffs;
}

/* ------------------------------------------------------------------ */
/* Jogador de teste — memória perfeita, só com o que a tela mostra     */
/* ------------------------------------------------------------------ */
export class TestPlayer {
  constructor(client, seed) {
    this.client = client;
    this.rng = mulberry32(seed);
    this.tableKnown = new Map(); // índice da mesa -> número
    this.edgeKnown = new Map(); // "alvo:borda" -> número
    this._turnRevealedEdges = new Set();
    this.blocked = new Map(); // número -> turno em que a trinca falhou na 3a carta
    this._lastTotal = 0;
    this.turnsPlayed = 0;
    this.triosMade = 0;
    this.misses = 0;
  }

  observe() {
    const c = this.client;
    tableState(c).forEach((st, idx) => {
      if (st.startsWith('revealed:')) this.tableKnown.set(idx, Number(st.split(':')[1]));
      if (st === 'removed') this.tableKnown.delete(idx);
    });
  }

  moves() {
    const c = this.client;
    const out = [];
    const seenThisTurn = this._turnMoves ?? new Set();
    for (const btn of c.document.querySelectorAll('#center-table-grid button[data-action="table-card"]')) {
      const idx = Number(btn.dataset.index);
      if (seenThisTurn.has(`table:${idx}`)) continue;
      out.push({ kind: 'table', index: idx, knownNum: this.tableKnown.get(idx) });
    }
    // Uma borda de mão pode ser clicada de novo no mesmo turno: depois que
    // a carta da ponta sai, a próxima carta vira a nova ponta (corrida).
    for (const btn of c.document.querySelectorAll('button[data-action="hand-edge"]')) {
      const target = Number(btn.dataset.target);
      const edge = btn.dataset.edge;
      const edgeKey = `${target}:${edge}`;
      // Se esta borda já foi revelada neste turno, a ponta atual é outra
      // carta (desconhecida) — o valor de edgeKnown só volta a valer no
      // próximo turno (se a carta voltar) ou some (se for trinca).
      let knownNum = this._turnRevealedEdges?.has(edgeKey) ? undefined : this.edgeKnown.get(edgeKey);
      // própria mão: o número está visível na tela
      const own = ownHandNums(c);
      if (own.length && target === this._myTargetId(c)) {
        knownNum = edge === 'min' ? own[0] : own[own.length - 1];
      }
      out.push({ kind: 'hand', target, edge, knownNum });
    }
    return out;
  }

  // id (data-target) da própria mão: é o botão de borda cuja carta é a
  // menor/maior da mão local — identificado pelo texto do dono ser o cliente.
  _myTargetId() {
    const c = this.client;
    const btns = [...c.document.querySelectorAll('#local-hand-container button[data-action="hand-edge"]')];
    if (!btns.length) return -1;
    return Number(btns[0].dataset.target);
  }

  counts() {
    const counts = {};
    const add = (n, k = 1) => { if (n !== undefined) counts[n] = (counts[n] || 0) + k; };
    for (const n of this.tableKnown.values()) add(n);
    const myId = this._myTargetId();
    for (const [k, n] of this.edgeKnown.entries()) {
      if (Number(k.split(':')[0]) !== myId) add(n);
    }
    const own = ownHandNums(this.client);
    if (own.length) {
      let runMin = 1;
      while (runMin < own.length && own[runMin] === own[0]) runMin += 1;
      add(own[0], Math.min(runMin, 3));
      if (runMin < own.length) {
        let runMax = 1;
        while (runMax < own.length - runMin && own[own.length - 1 - runMax] === own[own.length - 1]) runMax += 1;
        add(own[own.length - 1], Math.min(runMax, 3));
      }
      // tira a dupla contagem das pontas que já entraram via edgeKnown
      // (a própria mão não está em edgeKnown; só as dos outros estão)
    }
    return counts;
  }

  choose() {
    const c = this.client;
    const slots = turnSlots(c);
    const moves = this.moves();
    if (!moves.length) return null;
    const pick = (arr) => arr[Math.floor(this.rng() * arr.length)];
    if (slots.length > 0) {
      const target = slots[0];
      const known = moves.filter((m) => m.knownNum === target);
      if (known.length) return known[0];
      // Corrida: a 1ª carta saiu de uma borda de mão — a próxima carta
      // dessa mesma borda pode ser igual (mão ordenada). Tentar antes de
      // chutar aleatório.
      if (this._firstMove && this._firstMove.kind === 'hand') {
        const run = moves.find((m) => m.kind === 'hand' && m.target === this._firstMove.target && m.edge === this._firstMove.edge && m.knownNum === undefined);
        if (run) return run;
      }
      const unknown = moves.filter((m) => m.knownNum === undefined);
      return unknown.length ? pick(unknown) : pick(moves);
    }
    const counts = this.counts();
    // Se alguma trinca foi feita desde o ultimo turno, o tabuleiro mudou:
    // alvos bloqueados podem ter ficado alcancaveis de novo.
    const total = scoreTrios(this.client).total;
    if (total > this._lastTotal) { this.blocked.clear(); this._lastTotal = total; }
    const candidates = Object.keys(counts).map(Number).filter((n) => counts[n] >= 2 && !(this.blocked.has(n) && this.turnsPlayed - this.blocked.get(n) <= 8));
    candidates.sort((a, b) => {
      const fa = counts[a] >= 3 ? 1 : 0;
      const fb = counts[b] >= 3 ? 1 : 0;
      if (fa !== fb) return fb - fa;
      if (a === 7 || b === 7) return a === 7 ? -1 : 1;
      return counts[b] - counts[a];
    });
    if (candidates.length) {
      const known = moves.filter((m) => m.knownNum === candidates[0]);
      if (known.length) return known[0];
    }
    const unknown = moves.filter((m) => m.knownNum === undefined);
    return unknown.length ? pick(unknown) : pick(moves);
  }

  clickMove(move) {
    const c = this.client;
    if (move.kind === 'table') {
      c.click(`#center-table-grid button[data-action="table-card"][data-index="${move.index}"]`);
    } else {
      c.click(`button[data-action="hand-edge"][data-target="${move.target}"][data-edge="${move.edge}"]`);
    }
  }

  /** Joga UM turno do cliente. Devolve 'trio' | 'miss' | 'no-move' |
   *  'not-my-turn' | 'stuck-click' | 'incomplete'.
   *  Memória de bordas: no início do turno, edgeKnown vale (cartas da ponta
   *  antes do turno). Ao revelar uma borda, a ponta passa a ser outra carta
   *  (desconhecida) até o fim do turno; se o turno terminar em erro, as
   *  cartas voltam e a borda volta a ser a de antes (restaura); se terminar
   *  em trinca, as cartas somem (apaga). */
  async playTurn(pumpFn) {
    const c = this.client;
    if (!isMyTurn(c)) return 'not-my-turn';
    this._turnMoves = new Set();
    this._turnClicks = 0;
    this._turnEdgeFirst = new Set();
    this._firstMove = null;
    this._turnRevealedEdges = new Set();
    this._seenSlots = [];
    this.turnsPlayed += 1;
    const totalBefore = scoreTrios(c).total;
    let result = 'incomplete';
    for (let step = 0; step < 3; step++) {
      const slotsBefore = turnSlots(c).length;
      const move = this.choose();
      if (!move) { result = 'no-move'; break; }
      this._turnMoves.add(move.kind === 'table' ? `table:${move.index}` : `hand:${move.target}:${move.edge}`);
      this._turnClicks += 1;
      if (step === 0) this._firstMove = move;
      this.clickMove(move);
      // Convidado online: o clique só envia ACTION; a revelação volta por
      // STATE. Espera até os slots crescerem, o turno passar ou acabar.
      // Os slots de um erro são TRANSITÓRIOS: o timer de resolução (1200 ms
      // falso) limpa a mesa e passa a vez logo depois da revelação — se a
      // gente só olhar depois do timer, os slots já estão vazios e o erro
      // parece "não era minha vez". Por isso o snapshot é feito DEPOIS do
      // sleep (a entrega via BroadcastChannel já aconteceu) e ANTES de
      // rodar qualquer timer falso.
      const clients = pumpFn.clients ?? [c];
      let revealed = false;
      for (let r = 0; r < 60; r++) {
        await sleep(3);
        if (isMyTurn(c)) {
          const s = turnSlots(c);
          if (s.length) { this._seenSlots = [...s]; this.observe(); }
        }
        if (turnSlots(c).length > slotsBefore || !isMyTurn(c) || isGameOver(c)) { revealed = true; break; }
        for (const cc of clients) cc.drainOne();
        this.observe();
        if (turnSlots(c).length > slotsBefore || !isMyTurn(c) || isGameOver(c)) { revealed = true; break; }
      }
      if (!revealed && turnSlots(c).length === slotsBefore && isMyTurn(c)) { result = 'stuck-click'; break; }
      this.observe();
      // Se a resolução já limpou a mesa, usa o último snapshot do turno.
      const slotsNow = turnSlots(c);
      const slots = slotsNow.length ? slotsNow : this._seenSlots;
      if (slots.length) {
        const num = slots[slots.length - 1];
        if (move.kind === 'table') {
          this.tableKnown.set(move.index, num);
        } else {
          const key = `${move.target}:${move.edge}`;
          // Só o primeiro valor revelado da borda no turno vale como
          // memória: é a carta que estava na ponta antes do turno (e que
          // volta para lá se errar). Revelações seguintes da mesma borda
          // são cartas mais fundas, que não ficam na ponta.
          if (!this._turnEdgeFirst.has(key)) {
            this._turnEdgeFirst.add(key);
            this.edgeKnown.set(key, num);
          }
          this._turnRevealedEdges.add(key);
        }
      }
      const allEqual = slots.length > 0 && slots.every((n) => n === slots[0]);
      if (slots.length >= 2 && !allEqual) {
        if (slots.length === 3 && slots[1] === slots[0]) this.blocked.set(slots[0], this.turnsPlayed);
        this.misses += 1;
        result = 'miss';
        break;
      }
      if (slots.length === 3 && allEqual) {
        this.triosMade += 1;
        for (const m of this._turnMoves) {
          if (m.startsWith('table:')) this.tableKnown.delete(Number(m.split(':')[1]));
        }
        result = 'trio';
        break;
      }
      if (!isMyTurn(c)) { result = slots.length >= 2 ? 'miss' : 'not-my-turn'; break; }
    }
    // Fim do turno: erro -> as cartas voltam, as bordas voltam a ser as de
    // antes; trinca -> as cartas somem, as bordas ficam desconhecidas.
    const madeTrio = scoreTrios(c).total > totalBefore;
    if (result === 'trio' || madeTrio) {
      for (const k of this._turnRevealedEdges) this.edgeKnown.delete(k);
    }
    return result;
  }
}

/* ------------------------------------------------------------------ */
/* Montagem de partidas                                                */
/* ------------------------------------------------------------------ */
export function setLobby(client, { format = '1v1', ruleMode = 'classic', squad = 'bots' } = {}) {
  client.click(`[data-squad-btn="${squad}"]`);
  client.click(`[data-format-btn="${format}"]`);
  client.click(`[data-rule-btn="${ruleMode}"]`);
}

/** Cria sala online: host cria, convidado entra pelo código. */
export async function setupOnlinePair({ format = '1v1', ruleMode = 'classic', seed = 1, transport = 'real', hub = null }) {
  const host = createClient({ name: 'Anfitriao', seed, transport, hub });
  const guest = createClient({ name: 'Convidado', seed: seed + 1000, transport, hub });
  const clients = [host, guest];
  const pumpFn = async (opts) => pump(clients, { ...opts, onStep: () => { hostPlayer?.observe(); guestPlayer?.observe(); } });
  pumpFn.clients = clients;
  let hostPlayer = null;
  let guestPlayer = null;
  host.click('[data-squad-btn="online"]');
  await pump(clients, { maxRounds: 100 });
  const code = host.text('lobby-room-code');
  if (!/^[A-Z0-9]{4}$/.test(code)) throw new Error(`código da sala inválido: "${code}"`);
  guest.document.getElementById('input-join-room').value = code;
  guest.document.getElementById('join-form').dispatchEvent(new guest.window.Event('submit', { cancelable: true, bubbles: true }));
  const joined = await pumpUntil(clients, () => guest.text('room-status-pill').includes('Conectado'), { maxRounds: 200 });
  if (!joined.ok) {
    throw new Error(`convidado não conectou (seed ${seed}): host="${host.text('room-status-pill')}" guest="${guest.text('room-status-pill')}"`);
  }
  host.click(`[data-format-btn="${format}"]`);
  host.click(`[data-rule-btn="${ruleMode}"]`);
  await pump(clients, { maxRounds: 100 });
  hostPlayer = new TestPlayer(host, seed + 7);
  guestPlayer = new TestPlayer(guest, seed + 77);
  return { host, guest, clients, pumpFn, hostPlayer, guestPlayer, code };
}

export async function startOnlineMatch(pair) {
  const { host, guest, clients } = pair;
  host.click('#btn-start-match');
  const started = await pumpUntil(clients, () => !host.document.getElementById('game-screen').classList.contains('hidden')
    && !guest.document.getElementById('game-screen').classList.contains('hidden'), { maxRounds: 200 });
  if (!started.ok) throw new Error('a partida não iniciou nos dois clientes');
  await pump(clients, { maxRounds: 50 });
}

/** Roda uma partida online completa. Devolve o resultado com checagem de
 *  sincronização após cada turno e por papel (anfitrião/convidado). */
export async function playOnlineGame({ format = '1v1', ruleMode = 'classic', seed = 1, transport = 'real', hub = null, maxTurns = 400 } = {}) {
  const pair = await setupOnlinePair({ format, ruleMode, seed, transport, hub });
  await startOnlineMatch(pair);
  const result = await driveOnlineGame(pair, { maxTurns });
  const out = {
    format, ruleMode, seed, transport,
    ...result,
    hostErrors: pair.host.errors,
    guestErrors: pair.guest.errors,
  };
  pair.host.close();
  pair.guest.close();
  return out;
}

/** Partida contra bot (um cliente, modo bots) — regressão. */
export async function playBotGame({ format = '1v1', ruleMode = 'classic', seed = 1, maxTurns = 400 } = {}) {
  const client = createClient({ name: 'Teste', seed, transport: 'real' });
  const clients = [client];
  const pumpFn = async (opts) => pump(clients, opts);
  pumpFn.clients = clients;
  setLobby(client, { format, ruleMode, squad: 'bots' });
  client.click('#btn-start-match');
  await pump(clients, { maxRounds: 100 });
  const player = new TestPlayer(client, seed + 7);
  let turns = 0;
  let stuck = null;
  while (!isGameOver(client) && turns < maxTurns) {
    await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
    if (isGameOver(client)) break;
    if (!isMyTurn(client)) {
      stuck = { res: 'no-actor', turn: turns, state: visibleState(client) };
      break;
    }
    const res = await player.playTurn(pumpFn);
    await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
    turns += 1;
    if (res === 'stuck-click' || res === 'no-move') { stuck = { res, turn: turns, state: visibleState(client) }; break; }
  }
  const result = {
    format, ruleMode, seed, finished: isGameOver(client), turns,
    trios: scoreTrios(client), winner: gameOverInfo(client), stuck,
    playerTurns: player.turnsPlayed, errors: client.errors,
  };
  client.close();
  return result;
}

/* ------------------------------------------------------------------ */
/* Extração fiel de funções puras do app.js real                       */
/* ------------------------------------------------------------------ */
/** Extrai o texto de `function nome(...) { ... }` do app.js real e o
 *  avalia — o código testado é o texto exato do arquivo, não uma cópia. */
export function extractFunction(name) {
  const re = new RegExp(`function ${name}\\s*\\(`);
  const m = re.exec(APP_SRC);
  if (!m) throw new Error(`função ${name} não encontrada em js/app.js`);
  let i = APP_SRC.indexOf('{', m.index);
  let depth = 0;
  let j = i;
  for (; j < APP_SRC.length; j++) {
    if (APP_SRC[j] === '{') depth += 1;
    if (APP_SRC[j] === '}') { depth -= 1; if (depth === 0) break; }
  }
  const src = APP_SRC.slice(m.index, j + 1);
  const fn = new Function(`${src}; return ${name};`)();
  return fn;
}

/* ------------------------------------------------------------------ */
/* Motor com ganchos — para testes de falha (perda, duplicata, queda)  */
/* Não fecha os clientes: quem chama decide o que fazer depois.        */
/* ------------------------------------------------------------------ */
export async function driveOnlineGame(pair, { maxTurns = 400, onAfterTurn = null, stopWhen = null } = {}) {
  const { host, guest, clients, pumpFn, hostPlayer, guestPlayer } = pair;
  const syncDiffs = [];
  const triosByRole = { host: 0, guest: 0 };
  const checkSync = (where) => {
    const diffs = compareVisibleStates(host, guest);
    if (diffs.length) syncDiffs.push({ where, diffs, host: visibleState(host), guest: visibleState(guest) });
    return diffs;
  };
  const observeAll = () => { hostPlayer.observe(); guestPlayer.observe(); };
  let turns = 0;
  let stuck = null;
  let stopped = false;
  while (!isGameOver(host) && turns < maxTurns) {
    await pump(clients, { maxRounds: 200, onStep: observeAll });
    if (isGameOver(host)) break;
    let acted = false;
    for (const [player, who] of [[hostPlayer, 'host'], [guestPlayer, 'guest']]) {
      if (isGameOver(host)) break;
      if (!isMyTurn(player.client)) continue;
      const res = await player.playTurn(pumpFn);
      await pump(clients, { maxRounds: 200, onStep: observeAll });
      checkSync(`depois do turno ${who} (${res})`);
      turns += 1;
      acted = true;
      if (res === 'trio') triosByRole[who] += 1;
      if (res === 'stuck-click' || res === 'no-move') {
        stuck = { who, res, turn: turns, host: visibleState(host), guest: visibleState(guest) };
      }
      if (onAfterTurn) {
        const hook = await onAfterTurn({ who, res, turns, pair, checkSync, syncDiffs });
        if (hook && hook.stop) stopped = true;
      }
      if (stuck || stopped) break;
      if (stopWhen && stopWhen({ who, res, turns, pair })) { stopped = true; break; }
    }
    if (stuck || stopped) break;
    if (!acted) {
      await pump(clients, { maxRounds: 300, onStep: observeAll });
      if (!isGameOver(host) && !isMyTurn(host) && !isMyTurn(guest)) {
        stuck = { who: 'ninguem', res: 'no-actor', turn: turns, host: visibleState(host), guest: visibleState(guest) };
        break;
      }
    }
  }
  await pump(clients, { maxRounds: 100, onStep: observeAll });
  checkSync('fim');
  return {
    finished: isGameOver(host),
    guestFinished: isGameOver(guest),
    turns, stuck, syncDiffs, stopped,
    hostTrios: scoreTrios(host),
    guestTrios: scoreTrios(guest),
    winnerHost: gameOverInfo(host),
    winnerGuest: gameOverInfo(guest),
    triosByRole: { ...triosByRole, bot: Math.max(0, scoreTrios(host).total - triosByRole.host - triosByRole.guest) },
    hostTurns: hostPlayer.turnsPlayed,
    guestTurns: guestPlayer.turnsPlayed,
  };
}

/** Convidado entra de novo na sala (mesmo código) — simula recarregar a
 *  aba / voltar ao navegador no meio da partida. Devolve true se o
 *  convidado voltou a ficar "Conectado". */
export async function rejoinGuest(pair) {
  const { guest, clients } = pair;
  guest.document.getElementById('input-join-room').value = pair.code;
  guest.document.getElementById('join-form').dispatchEvent(new guest.window.Event('submit', { cancelable: true, bubbles: true }));
  const res = await pumpUntil(clients, () => guest.text('room-status-pill').includes('Conectado'), { maxRounds: 200 });
  await pump(clients, { maxRounds: 100 });
  return res.ok;
}

/** Copia o localStorage de um cliente (o que sobrevive a um recarregamento
 *  da página no mesmo aparelho). */
export function copyStorage(client) {
  const out = {};
  const ls = client.window.localStorage;
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    out[k] = ls.getItem(k);
  }
  return out;
}

/** Cria um cliente novo com o localStorage copiado de outro — simula
 *  recarregar a página / abrir nova aba no MESMO aparelho. */
export function reloadClient(oldClient, { name, seed, transport = 'fake', hub = null }) {
  return createClient({ name, seed, transport, hub, storage: copyStorage(oldClient) });
}

/** Partida "Passar Celular" (um aparelho, 2 ou 4 perfis locais). O jogador
 *  de teste joga os dois lados com memória compartilhada (mais forte que
 *  um humano real, que não veria as cartas do outro) — o objetivo é validar
 *  a lógica e a troca de vez/tela de privacidade, não a memória humana. */
export async function playPassGame({ format = '1v1', ruleMode = 'classic', seed = 1, maxTurns = 400 } = {}) {
  const client = createClient({ name: 'Teste', seed, transport: 'real' });
  const clients = [client];
  const pumpFn = async (opts) => pump(clients, opts);
  pumpFn.clients = clients;
  setLobby(client, { format, ruleMode, squad: 'pass' });
  client.click('#btn-start-match');
  await pump(clients, { maxRounds: 100 });
  const player = new TestPlayer(client, seed + 7);
  const privacyVisible = () => !client.document.getElementById('privacy-screen').classList.contains('hidden');
  let turns = 0;
  let stuck = null;
  while (!isGameOver(client) && turns < maxTurns) {
    await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
    if (privacyVisible()) {
      client.click('#btn-confirm-privacy');
      await pump(clients, { maxRounds: 50, onStep: () => player.observe() });
    }
    if (isGameOver(client)) break;
    if (!isMyTurn(client)) {
      // A tela de privacidade pode ter voltado (troca de vez): confirma de novo.
      if (privacyVisible()) continue;
      stuck = { res: 'no-actor', turn: turns, state: visibleState(client) };
      break;
    }
    const res = await player.playTurn(pumpFn);
    await pump(clients, { maxRounds: 200, onStep: () => player.observe() });
    turns += 1;
    if (res === 'stuck-click' || res === 'no-move') { stuck = { res, turn: turns, state: visibleState(client) }; break; }
  }
  const result = {
    format, ruleMode, seed, finished: isGameOver(client), turns,
    trios: scoreTrios(client), winner: gameOverInfo(client), stuck,
    playerTurns: player.turnsPlayed, errors: client.errors,
  };
  client.close();
  return result;
}

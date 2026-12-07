# Testes do Trinca Oculta

Suíte de testes unitários / de integração que roda o **código real do jogo**
(`js/app.js` + `index.html`) dentro de jsdom e joga partidas completas pela
interface real — cliques nos botões da mesa e das pontas MENOR/MAIOR, como um
jogador com memória das cartas que já foram reveladas. Nada da lógica do jogo
foi reescrita para testar: as únicas exceções são `buildShuffledDeck` e
`sortHandAscending`, extraídas do texto exato do `app.js` e avaliadas
(`extractFunction` em `tests/helpers.mjs`) — e os próprios testes dizem isso.

## Como rodar

```bash
npm install   # só jsdom como devDependency
npm test      # node --test tests/*.test.mjs (Node 24)
```

Para rodar um arquivo só: `node --test tests/online.test.mjs`
(ou `tests/bot.test.mjs`, `tests/rules.test.mjs`, `tests/deck.test.mjs`,
`tests/sweep.test.mjs`).

## O que cada arquivo cobre

| Arquivo | Cobertura |
|---|---|
| `tests/deck.test.mjs` | Baralho: 36 cartas, números 1–12 com exatamente 3 cópias cada; o embaralhamento varia com a semente; `sortHandAscending` ordena por número e desempata por id. |
| `tests/rules.test.mjs` | Regras: só as pontas MENOR/MAIOR são clicáveis (cartas do meio não); par + carta diferente volta as cartas e passa a vez, sem contar trinca; 3 iguais no mesmo turno contam exatamente 1 trinca e as cartas somem; vitória clássica (3 trincas ou a de 7) e picante (2 conectadas com diferença 7 ou a de 7). |
| `tests/bot.test.mjs` | Regressão contra bot: partidas completas em paralelo em 1v1/2v2 × clássico/picante; vitória clássica/picante; passar o celular 1v1 e 2v2 (troca de vez e tela de privacidade). |
| `tests/online.test.mjs` | **Modo online (prioridade — foi o modo em que o Eder jogou, como anfitrião):** partidas completas host + convidado via BroadcastChannel real, 1v1/2v2 × clássico/picante em paralelo, com checagem de sincronização (mão, mesa, placar, turno) após cada jogada; trinca do anfitrião e trinca do convidado, por papel; perda de STATE no meio do turno e na troca de vez (os dois se recuperam sozinhos — heartbeat + pedido de STATE, §6b); ACTION perdida (reenvio automático com ack) e duplicada (ignorada por aid); ACTION sem confirmação avisa "toque novamente"; STATE duplicado (ignorado); queda abrupta do convidado (o anfitrião não percebe; reentrada na mesma aba recupera); convidado que recarrega (volta à mesma partida, id estável por sala, sem ROOM_FULL); saída graciosa do convidado (bot assume o lugar e a partida continua). |
| `tests/online-ressinc.test.mjs` | **Correção de ressincronização (§6b):** anfitrião que recarrega — o convidado reconhece o retorno e a partida continua sem takeover (seed 95); tempo de turno DESLIGADO — STATE perdido na troca de vez se recupera sozinho pelo heartbeat (seed 75); regressão — partida online completa 1v1 clássico com trincas dos dois lados e placares iguais (seed 96). |
| `tests/sweep.test.mjs` (+ `tests/sweep-worker.mjs`) | Varredura em paralelo: 44 partidas completas em 4 worker threads — bots (4 combinações × 6 sementes), passar o celular (2 × 4) e online fake (4 × 3) — cada uma até o fim, com relatório por combinação (partidas terminadas, média de turnos, trincas por papel, vitórias por trinca de 7). |
| `tests/helpers.mjs` | Harness: cliente jsdom com o app real, timers falsos, PRNG com semente (o baralho é determinístico por semente), `TestPlayer` (memória perfeita só do que a tela mostra), `FakeHub`/`FakeBroadcastChannel` (descarta, duplica, desconecta) e os corredores de partida (`playBotGame`, `playPassGame`, `playOnlineGame`, `driveOnlineGame`). |

## Como reproduzir uma falha (semente)

Cada partida é determinada pela semente: o mesmo `seed` gera o mesmo baralho
(e o mesmo código de sala no online). No transporte fake (determinístico) a
partida inteira se repete; no BroadcastChannel real a sequência de jogadas
pode variar com o tempo de entrega das mensagens (o baralho é o mesmo, mas o
jogador pode ver uma carta um instante antes ou depois de decidir) — por
isso os testes afirmam propriedades (terminou, sem divergência, condição de
vitória válida), não a sequência exata de jogadas. Se um teste falhar, ele
imprime a combinação e a semente, por exemplo:

```
bots 2v2 classic seed 12: tinha que ter ao menos 3 trincas
```

Para reproduzir só aquele caso, rode um script curto com o harness:

```js
import { playBotGame } from './tests/helpers.mjs';
console.log(await playBotGame({ format: '2v2', ruleMode: 'classic', seed: 12 }));
```

ou, para o online, `playOnlineGame({ format: '1v1', ruleMode: 'classic', seed: 61 })`.

## Falhas conhecidas — CORRIGIDAS em 06/12/2026 (§6b de `js/app.js`)

As falhas 1, 2 e 3 abaixo eram documentadas aqui como "conhecidas" na suíte
original (branch `testes-trinca`, código original). Foram corrigidas nesta
versão e os testes que as reproduziam agora provam a correção:

1. **STATE perdido na troca de vez travava a partida — CORRIGIDO.**
   Agora há heartbeat (o anfitrião reenvia o STATE completo a cada 5s de
   silêncio) e pedido de STATE (o convidado pede o estado após 5s sem STATE
   novo), ambos pelo interval de 1s do relógio do turno (tempo real) —
   funciona com o tempo de turno em Off. Testes: `online.test.mjs`
   (seed 74) e `online-ressinc.test.mjs` (seed 75, tempo Off).
2. **Convidado que recarrega não voltava à partida (ROOM_FULL) —
   CORRIGIDO.** O id de cada papel na sala agora é persistido em
   localStorage (`trinca-oculta.netids.v1`, `netIdentity`); quem recarrega
   volta com o mesmo id. O LEAVE da aba antiga tem cortesia de 5s antes de
   virar bot, e reentrar na mesma sala pelo formulário não manda LEAVE
   (reconecta e pede o estado). Teste: `online.test.mjs` (seed 92).
3. **Anfitrião que recarrega não era reconhecido pelo convidado —
   CORRIGIDO.** O id do anfitrião é o mesmo após recarregar (identidade por
   sala) e o id do convidado fica salvo junto com a partida, então o
   convidado aceita o HOST_WELCOME/STATE e o anfitrião aceita o
   STATE_REQUEST do convidado conhecido. Teste: `online-ressinc.test.mjs`
   (seed 95).
4. **ACTION perdida sumia sem feedback — CORRIGIDO.** Cada ACTION carrega
   um id (aid); o anfitrião aplica uma só vez e devolve o aid no snapshot
   (ack). Sem ack em ~2s o convidado reenvia sozinho (até 3 tentativas) e,
   se nada confirmar, avisa "toque novamente". Testes: `online.test.mjs`
   (seeds 81 e 84).

## Falha conhecida restante (não é erro dos testes)

- **Queda abrupta do convidado não é percebida pelo anfitrião.** Não há
  detecção de presença: o anfitrião fica na partida esperando, sem aviso
  (o heartbeat envia STATE, mas o anfitrião não sabe se o convidado
  recebeu). Reproduzido em `tests/online.test.mjs` (a reentrada na mesma
  aba recupera). O convidado que cai abruptamente e volta é reconhecido
  pelo id estável; a partida continua.

## Achados anteriores que os testes cobrem

- **Bot travado no picante (semente 22, encontrado durante o trabalho):**
  o bot prioriza sempre a trinca de 7 e nunca tenta outros candidatos, então
  a partida pode ficar 110+ turnos sem trinca quando o 7 está enterrado no
  meio de uma mão — mesmo com trincas alcançáveis ([6, 12] naquele baralho).
  É uma falha da IA do bot, não da detecção da trinca. O `TestPlayer` (com
  tentativas de "run") termina essa semente; os testes de regras cobrem o
  picante com ela.
- **Memória de bordas do jogador de teste:** revelar uma borda muda a ponta
  da mão dentro do turno — o harness registra só o primeiro valor revelado
  por borda por turno e invalida a borda até o fim do turno, senão o jogador
  tentaria a mesma carta duas vezes no mesmo turno.

## O que NÃO é coberto

- **PeerJS (dois aparelhos):** `window.Peer` fica undefined nos testes — o
  online coberto é o caminho BroadcastChannel (duas abas do mesmo navegador).
- **Cliques reais no navegador / PWA no celular.**
- **Anfitrião que sai e bot assume o lugar, retomada de partida e tempo de
  turno:** essas funções existem no `app.js` (versão nova), mas NÃO são
  cobertas por estes testes — foram verificadas antes só com smoke test
  em jsdom, não com a suíte completa.
- O jogador de teste tem memória perfeita do que a tela mostra — ele é mais
  forte que um humano real (que esqueceria cartas), então os testes validam a
  lógica e a sincronização, não a dificuldade para um humano.

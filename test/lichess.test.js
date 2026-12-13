import test from 'node:test';
import assert from 'node:assert/strict';
import { ndjson, LichessApi, ApiError, allowedChallenge, BotGame, runBot, upgradeBotAccount } from '../src/lichess.js';
import { EngineClient } from '../src/engine-client.js';
import { boardFromUciPosition } from '../src/position.js';
import { DEFAULT_MODEL } from '../scripts/uci.js';

const full = (moves = '', status = 'started') => ({ type: 'gameFull', initialFen: 'startpos', variant: { key: 'standard' }, rated: false,
  white: { id: 'mine', title: 'BOT' }, black: { id: 'friend', title: 'BOT' },
  state: { moves, status, wtime: 1000, btime: 1000, winc: 0, binc: 0 } });
const state = moves => ({ type: 'gameState', ...full(moves).state });

test('NDJSON handles fragmented UTF-8, blank heartbeats, CRLF and a final line', async () => {
  const bytes = new TextEncoder().encode('\n{"name":"café"}\r\n\n{"type":"gameState"}');
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const records = [];
  for await (const record of ndjson(body)) records.push(record);
  assert.deepEqual(records, [{ name: 'café' }, { type: 'gameState' }]);
});

test('API uses the official host, an authorization header and respects a 429 cooldown', async () => {
  let request;
  const api = new LichessApi('test-private-token', { fetchImpl: async (url, options) => {
    request = { url, options };
    return new Response('{}', { status: 429, headers: { 'retry-after': '90' } });
  } });
  await assert.rejects(api.post('/api/challenge/friend', { rated: false }), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.retryMs, 90000);
    assert.ok(!error.message.includes('test-private-token'));
    return true;
  });
  assert.equal(request.url, 'https://lichess.org/api/challenge/friend');
  assert.equal(request.options.headers.Authorization, 'Bearer test-private-token');
  assert.equal(request.options.body.get('rated'), 'false');
});

test('accepts only the configured bot in casual standard clock games', () => {
  const challenge = { challenger: { id: 'friend', title: 'BOT' }, variant: { key: 'standard' }, rated: false, timeControl: { type: 'clock' } };
  assert.equal(allowedChallenge(challenge, 'FRIEND'), true);
  for (const change of [{ rated: true }, { challenger: { id: 'friend' } }, { challenger: { id: 'stranger', title: 'BOT' } },
    { variant: { key: 'chess960' } }, { timeControl: { type: 'correspondence' } }]) {
    assert.equal(allowedChallenge({ ...challenge, ...change }, 'friend'), false);
  }
});

test('refuses to run a bot client on an ordinary account before sending commands', async () => {
  await assert.rejects(runBot({ api: { request: async () => ({ id: 'mine' }) }, engine: {}, opponent: 'friend' }), /BOT account/);
});

test('account upgrade checks the explicitly named account and zero games before writing', async () => {
  let writes = 0;
  const api = account => ({ request: async () => account, post: async path => {
    assert.equal(path, '/api/bot/account/upgrade'); writes++; return { ok: true };
  } });
  await assert.rejects(upgradeBotAccount(api({ id: 'my-main', count: { all: 0 } }), 'my-bot'), /does not match/);
  await assert.rejects(upgradeBotAccount(api({ id: 'my-bot', count: { all: 1 } }), 'my-bot'), /zero previous games/);
  await assert.rejects(upgradeBotAccount(api({ id: 'my-bot' }), 'my-bot'), /zero previous games/);
  assert.equal((await upgradeBotAccount(api({ id: 'my-bot', title: 'BOT' }), 'MY-BOT')).upgraded, false);
  assert.equal(writes, 0);
  assert.equal((await upgradeBotAccount(api({ id: 'my-bot', count: { all: 0 } }), 'my-bot')).upgraded, true);
  assert.equal(writes, 1);
});

test('game stream drives a trained worker and submits one legal move despite duplicate updates', { timeout: 10000 }, async () => {
  const engine = new EngineClient(DEFAULT_MODEL);
  const posted = [];
  let handler;
  const api = {
    async stream(path, callback, signal) {
      handler = callback;
      callback(full('e2e4 e7e5'));
      callback(state('e2e4 e7e5'));
      callback(state('e2e4 e7e5'));
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    async post(path) {
      posted.push(path);
      const move = path.split('/').at(-1);
      const board = boardFromUciPosition('position startpos moves e2e4 e7e5');
      assert.doesNotThrow(() => board.move(move));
      handler({ ...state(`e2e4 e7e5 ${move}`), status: 'draw' });
      return { ok: true };
    },
  };
  try {
    await engine.ready;
    const game = new BotGame({ api, engine, gameId: 'abc', accountId: 'mine', opponent: 'friend', log: () => {} });
    await game.run();
    assert.equal(posted.length, 1);
    assert.ok(posted[0].startsWith('/api/bot/game/abc/move/'));
  } finally { await engine.close(); }
});

test('a stale search is stopped and cannot submit a move for the old position', async () => {
  let resolveSearch, stopped = 0, posted = 0;
  const engine = { search: () => new Promise(resolve => { resolveSearch = resolve; }), stop: () => { stopped++; } };
  const game = new BotGame({ api: { post: async () => { posted++; } }, engine,
    gameId: 'abc', accountId: 'mine', opponent: 'friend', log: () => {} });
  game.connection = new AbortController();
  game.handle(full());
  game.handle(state('e2e4'));
  const task = game.task;
  resolveSearch({ move: 'g1f3', depth: 1, nodes: 10, timeMs: 1 });
  await task;
  assert.ok(stopped > 0);
  assert.equal(posted, 0);
  // The updated position is now analyzed on the opponent's turn, without
  // sending a move. Let that independent background task finish as well.
  const background = game.task;
  assert.ok(background);
  resolveSearch({ move: 'e7e5', score: 20, depth: 1, nodes: 10, timeMs: 1 });
  await background;
  assert.equal(posted, 0);
  assert.equal(game.task, null);
});

test('background evaluations do not play for the opponent or repeat on duplicate states', async () => {
  let searches = 0, posted = 0;
  const logs = [];
  const game = new BotGame({ api: { post: async () => { posted++; } },
    engine: { search: async (_position, options) => {
      searches++;
      assert.ok(options.timeMs <= 250);
      return { move: 'e7e5', score: -230, depth: 2 };
    }, stop() {} }, gameId: 'abc', accountId: 'mine', opponent: 'friend', log: line => logs.push(line) });
  game.connection = new AbortController();
  game.handle(full('e2e4'));
  await game.task;
  game.handle(state('e2e4'));
  assert.equal(searches, 1);
  assert.equal(posted, 0);
  assert.ok(logs.some(line => line.includes('Evaluatie: +2.30') && line.includes('Wit staat duidelijk beter')));
});

test('online move drops name the player of the last move, even when the bot is Black', async () => {
  const logs = [];
  let call = 0, posted = 0;
  const game = new BotGame({ api: { post: async () => { posted++; } },
    engine: { search: async () => ++call === 1 ? { move: 'e2e4', score: 0, depth: 2 } :
      { move: 'e7e5', score: 250, depth: 2 }, stop() {} },
    gameId: 'abc', accountId: 'mine', opponent: 'friend', log: line => logs.push(line) });
  game.connection = new AbortController();
  game.handle({ ...full(), white: { id: 'friend', title: 'BOT' }, black: { id: 'mine', title: 'BOT' } });
  await game.task;
  game.handle(state('f2f3'));
  await game.task;
  assert.equal(posted, 1);
  assert.ok(logs.some(line => line.includes('MOGELIJKE BLUNDER van Wit na f3')));
  assert.ok(logs.some(line => line.includes('Evaluatie: -2.50') && line.includes('Zwart staat duidelijk beter')));
});

test('online analysis can flag the bot own move and handles mate without another search', async () => {
  let searches = 0;
  const logs = [];
  const game = new BotGame({ api: { post: async () => {} },
    engine: { search: async () => ++searches === 1 ? { move: 'f2f3', score: 0, depth: 2 } :
      { move: 'e7e5', score: 250, depth: 2 }, stop() {} },
    gameId: 'abc', accountId: 'mine', opponent: 'friend', log: line => logs.push(line) });
  game.connection = new AbortController();
  game.handle(full());
  await game.task;
  game.handle(state('f2f3'));
  await game.task;
  assert.ok(logs.some(line => line.includes('BLUNDER van Wit na f3')));
  const count = searches;
  game.handle({ ...state('f2f3 e7e5 g2g4 d8h4'), status: 'mate', winner: 'black' });
  assert.equal(searches, count);
  assert.ok(logs.some(line => line.includes('schaakmat | Zwart wint')));
});

test('uncertain move submissions force reconciliation instead of blind duplicate requests', async () => {
  let calls = 0;
  const game = new BotGame({
    api: { post: async () => { calls++; throw new TypeError('fetch failed'); } },
    engine: { search: async () => ({ move: 'e2e4', depth: 1, nodes: 10, timeMs: 1 }), stop() {} },
    gameId: 'abc', accountId: 'mine', opponent: 'friend', log: () => {},
  });
  game.connection = new AbortController();
  game.handle(full());
  await game.task;
  assert.equal(game.connection.signal.aborted, true);
  game.handle(state(''));
  assert.equal(calls, 1);
});

test('gameFull opponent and variant are verified before searching', () => {
  let searches = 0;
  const game = new BotGame({ api: {}, engine: { search() { searches++; } },
    gameId: 'abc', accountId: 'mine', opponent: 'friend' });
  for (const changed of [{ ...full(), rated: true }, { ...full(), black: { id: 'friend' } },
    { ...full(), black: { id: 'someone', title: 'BOT' } }]) assert.throws(() => game.handle(changed), /casual standard/);
  assert.equal(searches, 0);
});

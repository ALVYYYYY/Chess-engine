import { setTimeout as delay } from 'node:timers/promises';
import { boardFromUciPosition, applyUciMove } from './position.js';
import { allocateTime, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES } from './time.js';
import { GameAnalysis } from './game-analysis.js';

export class ApiError extends Error {
  constructor(path, response) {
    super(`Lichess ${response.status}: ${path}`);
    this.status = response.status;
    this.retryMs = response.status === 429 ? Math.max(60000, Number(response.headers.get('retry-after')) * 1000 || 0) : 1000;
  }
}

export async function* ndjson(body) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (line) yield JSON.parse(line);
      }
      if (pending.length > 1048576) throw new Error('Lichess stream line is too large');
      if (done) { if (pending.trim()) yield JSON.parse(pending); break; }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export class LichessApi {
  constructor(token, { fetchImpl = fetch, signal } = {}) {
    if (!token || /\s/.test(token)) throw new Error('Set LICHESS_BOT_TOKEN to your private bot:play token');
    this.token = token; this.fetch = fetchImpl; this.signal = signal;
    this.cooldownUntil = 0;
  }
  async waitCooldown(signal = this.signal) {
    const wait = this.cooldownUntil - Date.now();
    if (wait > 0) await delay(wait, undefined, { signal });
  }
  responseError(path, response) {
    const error = new ApiError(path, response);
    if (error.status === 429) this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + error.retryMs);
    return error;
  }
  async request(path, { method = 'GET', params } = {}) {
    await this.waitCooldown();
    const response = await this.fetch(`https://lichess.org${path}`, {
      method, headers: { Authorization: `Bearer ${this.token}`, ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: params ? new URLSearchParams(params) : undefined,
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(this.signal ? [this.signal] : [])]),
    });
    if (!response.ok) { await response.body?.cancel(); throw this.responseError(path, response); }
    return response.json();
  }
  post(path, params) { return this.request(path, { method: 'POST', params }); }
  async stream(path, handler, signal) {
    await this.waitCooldown(signal);
    const idle = new AbortController();
    let timer;
    const reset = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(new Error('Lichess stream timed out')), 45000); };
    reset();
    const combined = AbortSignal.any([idle.signal, ...[this.signal, signal].filter(Boolean)]);
    try {
      const response = await this.fetch(`https://lichess.org${path}`, {
        headers: { Authorization: `Bearer ${this.token}` }, signal: combined,
      });
      if (!response.ok) { await response.body?.cancel(); throw this.responseError(path, response); }
      // Heartbeat blank lines must reset the watchdog too.
      const watched = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
        reset(); controller.enqueue(chunk);
      } }));
      for await (const event of ndjson(watched)) await handler(event);
    } finally { clearTimeout(timer); }
  }
}

export function allowedChallenge(challenge, opponent) {
  return challenge.challenger?.title === 'BOT' &&
    challenge.challenger?.id?.toLowerCase() === opponent.toLowerCase() &&
    challenge.variant?.key === 'standard' && challenge.rated === false && challenge.timeControl?.type === 'clock';
}

export async function upgradeBotAccount(api, expectedName) {
  const account = await api.request('/api/account');
  if (account.id.toLowerCase() !== expectedName.toLowerCase()) throw new Error('Token account does not match the explicitly named upgrade account');
  if (account.title === 'BOT') return { ...account, upgraded: false };
  if (account.count?.all !== 0) throw new Error('Only a new account with zero previous games can become a BOT');
  await api.post('/api/bot/account/upgrade');
  return { ...account, title: 'BOT', upgraded: true };
}

export function gamePosition(initialFen, moves = '') {
  return `position ${initialFen === 'startpos' ? 'startpos' : `fen ${initialFen}`}${moves.trim() ? ` moves ${moves.trim()}` : ''}`;
}

export class BotGame {
  constructor({ api, engine, gameId, accountId, opponent, signal, log = console.error,
    maxTimeMs = 25000, maxDepth = DEFAULT_MAX_DEPTH, maxNodes = DEFAULT_MAX_NODES }) {
    Object.assign(this, { api, engine, gameId, accountId, opponent, signal, log, maxTimeMs, maxDepth, maxNodes });
    this.state = null; this.task = null; this.finished = false; this.submitted = null;
    this.analysis = new GameAnalysis();
    this.analyzedMoves = null;
  }
  handle(event) {
    if (event.type === 'gameFull') {
      const mine = event.white.id?.toLowerCase() === this.accountId.toLowerCase() ? 'white' :
        event.black.id?.toLowerCase() === this.accountId.toLowerCase() ? 'black' : null;
      const other = mine === 'white' ? event.black : event.white;
      if (!mine || event.variant.key !== 'standard' || event.rated || other.title !== 'BOT' ||
          other.id?.toLowerCase() !== this.opponent.toLowerCase()) {
        throw new Error('This client plays only casual standard games against the configured bot');
      }
      this.color = mine === 'white' ? 'w' : 'b';
      this.initialFen = event.initialFen || 'startpos';
      this.handle({ ...event.state, type: 'gameState' });
    } else if (event.type === 'gameState' && this.color) {
      this.state = { ...event, receivedAt: performance.now() };
      if (event.status !== 'started') {
        this.finished = true;
        this.engine.stop();
        this.connection.abort();
        const board = boardFromUciPosition(gamePosition(this.initialFen, event.moves || ''));
        if (board.isGameOver()) this.reportAssessment(board);
        else if (event.winner) this.log(`game=${this.gameId} Partij afgelopen: ${event.winner === 'white' ? 'Wit' : 'Zwart'} wint.`);
        else this.log(`game=${this.gameId} Partij afgelopen: ${event.status}.`);
        this.log(`game=${this.gameId} status=${event.status}${event.winner ? ` winner=${event.winner}` : ''}`);
      } else {
        if (this.task && this.searchMoves !== event.moves) this.engine.stop();
        this.pump();
      }
    }
  }
  reportAssessment(board, result) {
    const report = this.analysis.observe(board, result);
    this.log(`game=${this.gameId} ${report.text}`);
    if (report.warning) this.log(`game=${this.gameId} ${report.warning}`);
  }
  pump() {
    if (this.task || !this.state || this.finished || this.signal?.aborted || this.connection.signal.aborted) return;
    const state = this.state, moves = state.moves || '';
    if (this.submitted === moves) return;
    const position = gamePosition(this.initialFen, moves);
    const board = boardFromUciPosition(position);
    if (board.isGameOver()) {
      if (this.analyzedMoves !== moves) this.reportAssessment(board);
      this.analyzedMoves = moves;
      return;
    }
    const playing = board.turn() === this.color;
    if (!playing && this.analyzedMoves === moves) return;
    let timeMs = Math.min(250, this.maxTimeMs);
    if (playing) {
      const remaining = (this.color === 'w' ? state.wtime : state.btime) - (performance.now() - state.receivedAt);
      const increment = this.color === 'w' ? state.winc : state.binc;
      timeMs = Math.min(this.maxTimeMs, allocateTime({ remainingMs: Math.max(1, remaining), incrementMs: increment, overheadMs: 1000 }));
      if (state.expiration) timeMs = Math.min(timeMs, Math.max(1, state.expiration.millisToMove - state.expiration.idleMillis - 1000));
      // Opening moves must also beat Lichess's first-move abandonment timer.
      if (moves.trim().split(/\s+/).filter(Boolean).length < 2) timeMs = Math.min(timeMs, 3000);
    }
    this.searchMoves = moves;
    this.task = this.engine.search(position, { timeMs, maxDepth: this.maxDepth, maxNodes: this.maxNodes })
      .then(async result => {
        if (this.finished || this.signal?.aborted || this.connection.signal.aborted || this.state.moves !== moves) return;
        this.reportAssessment(board, result);
        if (!playing) { this.analyzedMoves = moves; return; }
        if (!result.move) return;
        this.analysis.expectBestMove(board, result);
        applyUciMove(board, result.move); // Validate locally before submitting.
        this.submitted = moves;
        await this.api.post(`/api/bot/game/${encodeURIComponent(this.gameId)}/move/${result.move}`);
        this.log(`game=${this.gameId} move=${result.move} depth=${result.depth} nodes=${result.nodes} time_ms=${Math.round(result.timeMs)}`);
      }).catch(error => {
        if (!this.signal?.aborted && !this.finished) {
          this.failure = error;
          this.connection.abort(); // Reconcile uncertain submissions with fresh server state.
        }
      }).finally(() => {
        this.task = null;
        if (!this.connection.signal.aborted) {
          try { this.pump(); } catch (error) { this.failure = error; this.connection.abort(); }
        }
      });
  }
  async run() {
    let retryMs = 1000;
    try {
      while (!this.finished && !this.signal?.aborted) {
        this.connection = new AbortController();
        this.failure = null; this.state = null; this.submitted = null;
        let error;
        try {
          await this.api.stream(`/api/bot/game/stream/${encodeURIComponent(this.gameId)}`, event => this.handle(event), this.connection.signal);
          if (this.failure) throw this.failure;
        } catch (caught) { error = this.failure || caught; }
        this.connection.abort();
        this.engine.stop();
        if (this.task) await this.task;
        if (this.finished || this.signal?.aborted) break;
        if (error && !(error instanceof ApiError) && !/fetch|network|terminated|timeout|abort|socket/i.test(error.message)) throw error;
        if ([401, 403, 404].includes(error?.status)) throw error;
        this.log(`game=${this.gameId} reconnecting${error ? `: ${error.message}` : ''}`);
        await delay(Math.max(retryMs, error?.retryMs || 0), undefined, { signal: this.signal });
        retryMs = Math.min(30000, retryMs * 2);
      }
    } finally { this.engine.stop(); if (this.task) await this.task; }
  }
}

export async function runBot({ api, engine, opponent, signal, log = console.error, challenge = false, ...limits }) {
  const account = await api.request('/api/account');
  if (account.title !== 'BOT') throw new Error('Use a separate upgraded BOT account; see docs/lichess.md');
  if (account.id.toLowerCase() === opponent.toLowerCase()) throw new Error('Opponent must be a different bot');
  log(`Bot ${account.username} ready; allowed opponent: ${opponent}`);
  log('Evaluatie vanuit Wit: + is beter voor Wit, - voor Zwart. Mogelijke blunders komen uit de eigen engine; achtergrondanalyse stopt zodra een nieuwe zet binnenkomt.');
  let active = null, activeController = null, pendingChallenge = null, retryMs = 1000;
  function startGame(id) {
    if (active) return;
    activeController = new AbortController();
    pendingChallenge = null;
    const game = new BotGame({ api, engine, gameId: id, accountId: account.id, opponent,
      signal: AbortSignal.any([activeController.signal, ...[signal].filter(Boolean)]), log, ...limits });
    active = game.run().catch(error => { if (!signal?.aborted) log(`Game stopped: ${error.message}`); })
      .finally(() => { active = null; });
  }
  try {
    if (challenge) {
      await api.post(`/api/challenge/${encodeURIComponent(opponent)}`, {
        'clock.limit': '600', 'clock.increment': '5', rated: 'false', variant: 'standard', color: 'random',
      });
      log('Casual 10+5 challenge sent');
    }
    while (!signal?.aborted) {
      try {
        // Resume after process/network restarts using the full authoritative history.
        const playing = await api.request('/api/account/playing');
        for (const game of playing.nowPlaying || []) {
          if ((game.opponent?.id || game.opponent?.username)?.toLowerCase() === opponent.toLowerCase()) startGame(game.gameId);
        }
        await api.stream('/api/stream/event', async event => {
          retryMs = 1000;
          if (event.type === 'challenge') {
            const challenge = event.challenge;
            if (allowedChallenge(challenge, opponent) && !active && !pendingChallenge) {
              pendingChallenge = challenge.id;
              try { await api.post(`/api/challenge/${encodeURIComponent(challenge.id)}/accept`); }
              catch (error) { pendingChallenge = null; throw error; }
            } else await api.post(`/api/challenge/${encodeURIComponent(challenge.id)}/decline`, { reason: active ? 'later' : 'generic' });
          } else if (event.type === 'gameStart') startGame(event.game.id);
          else if (['challengeCanceled', 'challengeDeclined'].includes(event.type) && event.challenge.id === pendingChallenge) pendingChallenge = null;
        }, signal);
      } catch (error) {
        if (signal?.aborted) break;
        if ([401, 403].includes(error.status)) throw error;
        log(`Event stream reconnecting: ${error.message}`);
        retryMs = Math.max(retryMs, error.retryMs || 0);
      }
      if (!signal?.aborted) await delay(retryMs, undefined, { signal });
      retryMs = Math.min(60000, retryMs * 2);
    }
  } finally { activeController?.abort(); engine.stop(); if (active) await active; }
}

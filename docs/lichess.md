# UCI & Lichess Bot Setup

## UCI Interface

Any UCI-compatible GUI or match manager (or the official `lichess-bot` bridge) can launch the engine directly:

```sh
node scripts/uci.js --model data/model-tactical-candidate.json
```

Supported options:

- `--model <path>`: path to saved JSON weights (defaults to `data/lichess-10000-bounded-h64-e40.json`)
- `--depth <N>`: maximum search depth
- `--nodes <N>`: maximum node cap per search

Search runs in a worker thread so `stop` and `isready` remain responsive during `go infinite` or long searches. Pondering is disabled.

## Built-In Lichess Bot Client

The repository includes a standalone Node.js Lichess Bot API client (`scripts/lichess-bot.js`) that streams game events, tracks clocks, validates outgoing moves, logs live evaluations, and reconnects on transient network errors.

### 1. Verify Local Setup

```sh
npm run bot -- --check
```

This loads the weights, starts the worker thread, and verifies move generation without contacting Lichess.

### 2. Prepare a Dedicated Bot Account

1. Create a fresh Lichess account (with zero played games). Do not use a personal account.
2. Generate a personal API token with the `bot:play` scope.
3. Upgrade the account to a `BOT` account (irreversible per the Lichess API):
   ```sh
   npm run bot -- --upgrade YOUR_BOT_USERNAME
   ```
   The token can be entered at the hidden prompt or supplied via `LICHESS_BOT_TOKEN`.
4. Confirm `title: BOT`:
   ```sh
   npm run bot -- --account
   ```

### 3. Run the Bot

Accept casual standard-clock challenges from a specific bot opponent:

```sh
npm run bot -- --opponent OPPONENT_BOT --model data/model-tactical-candidate.json
```

Add `--challenge` to send a 10+5 casual challenge automatically, or `--max-time-ms 1000` to cap per-move thinking time during testing.

At startup, the client prints the resolved model path, SHA-256 weight hash, and active search limits. Time allocation reserves 1000 ms for network overhead and caps early opening moves at 3 s to avoid first-move timeouts.

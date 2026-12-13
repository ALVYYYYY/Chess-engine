import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EngineClient } from '../src/engine-client.js';
import { LichessApi, runBot, upgradeBotAccount } from '../src/lichess.js';
import { DEFAULT_MODEL } from './uci.js';
import { readSecret } from '../src/secret.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

async function main() {
  const options = { model: DEFAULT_MODEL, maxTimeMs: 25000, maxDepth: 64, maxNodes: 2000000 };
  for (let i = 2; i < process.argv.length; i++) {
    const key = process.argv[i];
    if (['--check', '--account', '--challenge'].includes(key)) { options[key.slice(2)] = true; continue; }
    if (!['--model', '--opponent', '--upgrade', '--max-time-ms', '--depth', '--nodes'].includes(key)) throw new Error(`Unknown option: ${key}`);
    const value = process.argv[++i];
    if (value === undefined) throw new Error(`Missing ${key}`);
    if (key === '--model') options.model = resolve(value);
    else if (key === '--opponent') options.opponent = value;
    else if (key === '--upgrade') options.upgrade = value;
    else options[{ '--max-time-ms': 'maxTimeMs', '--depth': 'maxDepth', '--nodes': 'maxNodes' }[key]] = Number(value);
  }
  if (![options.maxTimeMs, options.maxDepth, options.maxNodes].every(n => Number.isInteger(n) && n > 0) ||
      (options.opponent && !/^[a-zA-Z0-9_-]{2,30}$/.test(options.opponent))) throw new Error('Invalid bot settings');
  if (!options.check && !options.account && !options.upgrade && !options.opponent) throw new Error('Use --opponent OPPONENT_BOT or --check; see docs/lichess.md');
  const engine = new EngineClient(options.model);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await engine.ready;
    if (options.check) {
      const result = await engine.search('position startpos', { maxDepth: 1, timeMs: 1000 });
      if (!result.move || result.depth < 1) throw new Error('Local engine check did not complete');
      console.log(`Ready: trained model loaded, worker responds, legal move=${result.move}, depth=${result.depth}`);
      console.log(`Model: ${options.model}`);
      console.log('No connection to Lichess was made.');
      return;
    }
    console.log(`Model: ${options.model}`);
    console.log(`Model SHA256: ${createHash('sha256').update(readFileSync(options.model)).digest('hex')}`);
    console.log(`Zoeklimieten: maximaal ${options.maxTimeMs} ms, diepte ${options.maxDepth}, ${options.maxNodes} nodes.`);
    const token = process.env.LICHESS_BOT_TOKEN || await readSecret('Lichess bot:play token (hidden): ');
    const api = new LichessApi(token, { signal: controller.signal });
    if (options.upgrade) {
      const account = await upgradeBotAccount(api, options.upgrade);
      console.log(account.upgraded ? `${account.username} is now a BOT account (permanent conversion)` : `${account.username} is already a BOT account`);
      return;
    }
    if (options.account) {
      const account = await api.request('/api/account');
      console.log(`Account: ${account.username}; title: ${account.title || 'human'}`);
      if (account.title !== 'BOT') throw new Error('Account has not been upgraded; see docs/lichess.md');
      return;
    }
    await runBot({ api, engine, ...options, signal: controller.signal });
  } catch (error) { if (!controller.signal.aborted) throw error; }
  finally {
    controller.abort();
    await engine.close();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

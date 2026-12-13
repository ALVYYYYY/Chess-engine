import { emitKeypressEvents } from 'node:readline';

// Read from the terminal without echoing the token or putting it in shell history.
export function readSecret(prompt, input = process.stdin, output = process.stderr) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') throw new Error('Use an interactive terminal, or set LICHESS_BOT_TOKEN privately');
  const wasRaw = !!input.isRaw, wasFlowing = input.readableFlowing;
  emitKeypressEvents(input);
  input.setRawMode(true); input.resume();
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    function finish(error) {
      input.removeListener('keypress', keypress);
      input.setRawMode(wasRaw);
      if (wasFlowing !== true) input.pause();
      output.write('\n');
      if (error) reject(error); else resolve(value.trim());
    }
    function keypress(text, key = {}) {
      if (key.ctrl && ['c', 'd'].includes(key.name)) return finish(new Error('Token entry cancelled'));
      if (['return', 'enter'].includes(key.name)) return finish();
      if (key.name === 'backspace') value = value.slice(0, -1);
      else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) value += text;
    }
    input.on('keypress', keypress);
  });
}

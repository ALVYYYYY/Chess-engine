import { parentPort, workerData } from 'node:worker_threads';
import { loadModel, neuralEvaluation } from './model.js';
import { materialEvaluation } from './evaluation.js';
import { boardFromUciPosition } from './position.js';
import { search } from './search.js';

try {
  const evaluate = workerData.model ? neuralEvaluation(loadModel(workerData.model)) : materialEvaluation;
  parentPort.on('message', ({ position, options, stopBuffer }) => {
    try {
      const board = boardFromUciPosition(position);
      const result = search(board, { ...options, evaluate, stopSignal: new Int32Array(stopBuffer),
        onIteration: result => parentPort.postMessage({ type: 'iteration', result }) });
      parentPort.postMessage({ type: 'result', result });
    } catch (error) { parentPort.postMessage({ type: 'failure', error: error.message }); }
  });
  parentPort.postMessage({ type: 'ready' });
} catch (error) { parentPort.postMessage({ type: 'failure', error: error.message }); }

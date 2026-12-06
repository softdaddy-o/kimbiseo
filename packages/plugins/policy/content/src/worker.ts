import { parentPort, workerData } from 'node:worker_threads';
import { evaluateWire } from './match.js';
import type { WireRule } from './match.js';

// One evaluation per worker. The parent ends the worker when it takes too long.
const input = workerData as { rules: WireRule[]; payload: unknown };
// Tells the parent that start-up is over, so the time limit counts matching time only.
parentPort?.postMessage({ ready: true });
parentPort?.postMessage({ result: evaluateWire(input.rules, input.payload) });

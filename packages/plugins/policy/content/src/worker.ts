import { parentPort, workerData } from 'node:worker_threads';
import { evaluateWire } from './match.js';
import type { WireRule } from './match.js';

// One evaluation per worker. The parent ends the worker when it takes too long.
const input = workerData as { rules: WireRule[]; payload: unknown };
parentPort?.postMessage(evaluateWire(input.rules, input.payload));

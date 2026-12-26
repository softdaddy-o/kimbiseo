import { parentPort, workerData } from 'node:worker_threads';
import { withFrameLinks } from './frame-links.js';

/** One document in its own thread (frame-document.ts). */
parentPort?.postMessage(withFrameLinks(workerData as string));

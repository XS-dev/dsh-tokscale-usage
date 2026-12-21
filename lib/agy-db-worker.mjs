// Thin worker_threads entry delegating to shared streaming lib/agy-proto.mjs (zero duplicated protobuf/alias code).
import { parentPort, workerData } from 'node:worker_threads';
import { decodeAntigravityDb } from './agy-proto.mjs';

const jobs = Array.isArray(workerData?.jobs) ? workerData.jobs : [];
parentPort?.postMessage(jobs.map(decodeAntigravityDb));

import { parentPort, workerData } from 'node:worker_threads';
import { parseAny } from './parse.ts';

const { kind, buf, maxPages } = workerData as { kind: 'pdf' | 'docx' | 'text'; buf: Uint8Array; maxPages: number };
parseAny(kind, Buffer.from(buf), maxPages)
  .then((doc) => parentPort!.postMessage({ ok: true, doc }))
  .catch((e) => parentPort!.postMessage({ ok: false, error: String(e?.message ?? e) }));

import { parseAny } from './parse.ts';

process.once('message', (msg: { kind: 'pdf' | 'docx' | 'text'; buf: Uint8Array; maxPages: number }) => {
  parseAny(msg.kind, Buffer.from(msg.buf), msg.maxPages)
    .then((doc) => process.send!({ ok: true, doc }, () => process.exit(0)))
    .catch((e) => process.send!({ ok: false, error: String(e?.message ?? e) }, () => process.exit(0)));
});

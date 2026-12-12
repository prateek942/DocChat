import { config } from './config.ts';

export type Embedder = {
  name: string;
  embed(texts: string[], kind: 'doc' | 'query'): Promise<Float32Array[]>;
};

const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

async function local(): Promise<Embedder> {
  const { pipeline } = await import('@huggingface/transformers');
  const extractor: any = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5');
  return {
    name: 'local:bge-small-en-v1.5',
    async embed(texts, kind) {
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += 16) {
        const batch = texts.slice(i, i + 16).map((t) => (kind === 'query' ? BGE_QUERY_PREFIX + t : t));
        const res = await extractor(batch, { pooling: 'cls', normalize: true });
        const dim = res.dims[1];
        for (let j = 0; j < batch.length; j++) out.push(Float32Array.from(res.data.slice(j * dim, (j + 1) * dim)));
      }
      return out;
    },
  };
}

function voyage(): Embedder {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY not set');
  return {
    name: `voyage:${config.voyageModel}`,
    async embed(texts, kind) {
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += 64) {
        const r = await fetch('https://api.voyageai.com/v1/embeddings', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ input: texts.slice(i, i + 64), model: config.voyageModel, input_type: kind === 'query' ? 'query' : 'document', truncation: true }),
        });
        if (!r.ok) throw new Error(`voyage ${r.status}`);
        const j: any = await r.json();
        for (const d of j.data) {
          const v = Float32Array.from(d.embedding as number[]);
          let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
          out.push(v.map((x) => x / n));
        }
      }
      return out;
    },
  };
}

let cached: Promise<Embedder | null> | null = null;
/** Returns null (keyword-only retrieval) if embeddings are disabled, fail, or stall on download. */
export function getEmbedder(): Promise<Embedder | null> {
  cached ??= (async () => {
    try {
      if (config.embeddings === 'none') return null;
      if (config.embeddings === 'voyage') return voyage();
      let t: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error('model load timed out')), 30_000); });
      try { return await Promise.race([local(), timeout]); } finally { clearTimeout(t!); }
    } catch (e) {
      console.error('[embeddings] unavailable, falling back to keyword-only retrieval:', (e as Error).message);
      return null;
    }
  })();
  return cached;
}

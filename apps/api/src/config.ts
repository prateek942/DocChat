const env = process.env;
const int = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d);

export const config = {
  port: int(env.PORT, 4000),
  appOrigin: env.APP_ORIGIN ?? 'http://localhost:3000',
  dataDir: env.DATA_DIR ?? './data',
  cookieSecure: env.COOKIE_SECURE === 'true',
  sessionDays: 14,
  maxFileBytes: int(env.MAX_FILE_MB, 25) * 1024 * 1024,
  maxPages: int(env.MAX_PAGES, 400),
  maxChunksPerDoc: 4000,
  maxDocsPerUser: int(env.MAX_DOCS_PER_USER, 200),
  parseTimeoutMs: int(env.PARSE_TIMEOUT_MS, 90_000),
  parseInWorker: env.PARSE_IN_WORKER !== 'false',
  llmProvider: (env.LLM_PROVIDER ?? 'anthropic') as 'anthropic' | 'mock',
  anthropicModel: env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5',
  embeddings: (env.EMBEDDINGS ?? 'local') as 'local' | 'voyage' | 'none',
  voyageModel: env.VOYAGE_MODEL ?? 'voyage-3.5-lite',
  // retrieval
  topK: 8,
  minDense: Number(env.MIN_DENSE ?? 0.45),
};
export type Config = typeof config;

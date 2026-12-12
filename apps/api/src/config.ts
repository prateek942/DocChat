const env = process.env;
const ne = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
const int = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d);
const llmProvider = (ne(env.LLM_PROVIDER) ?? (ne(env.OPENROUTER_API_KEY) && !ne(env.ANTHROPIC_API_KEY) ? 'openrouter' : ne(env.OPENAI_API_KEY) && !ne(env.ANTHROPIC_API_KEY) ? 'openai' : 'anthropic')) as 'anthropic' | 'openrouter' | 'openai' | 'mock';

export const config = {
  port: int(env.PORT, 4000),
  appOrigin: ne(env.APP_ORIGIN) ?? 'http://localhost:3000',
  dataDir: ne(env.DATA_DIR) ?? './data',
  cookieSecure: env.COOKIE_SECURE === 'true',
  sessionDays: 14,
  maxFileBytes: int(env.MAX_FILE_MB, 25) * 1024 * 1024,
  maxPages: int(env.MAX_PAGES, 400),
  maxChunksPerDoc: 4000,
  maxDocsPerUser: int(env.MAX_DOCS_PER_USER, 200),
  parseTimeoutMs: int(env.PARSE_TIMEOUT_MS, 90_000),
  parseInWorker: env.PARSE_IN_WORKER !== 'false',
  llmProvider,
  anthropicModel: ne(env.ANTHROPIC_MODEL) ?? 'claude-sonnet-4-5',
  openaiBaseUrl: (ne(env.OPENAI_BASE_URL) ?? (llmProvider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, ''),
  openaiModel: ne(env.OPENROUTER_MODEL) ?? ne(env.OPENAI_MODEL) ?? (llmProvider === 'openrouter' ? 'openrouter/free' : 'gpt-4o-mini'),
  embeddings: (ne(env.EMBEDDINGS) ?? 'local') as 'local' | 'voyage' | 'none',
  voyageModel: ne(env.VOYAGE_MODEL) ?? 'voyage-3.5-lite',
  // retrieval
  topK: 8,
  minDense: Number(env.MIN_DENSE ?? 0.45),
};
export type Config = typeof config;

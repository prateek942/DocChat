import { join } from 'node:path';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { createApp } from './app.ts';
import { makeLLM } from './llm.ts';
import { getEmbedder } from './embed.ts';

const missingKey =
  (config.llmProvider === 'anthropic' && !process.env.ANTHROPIC_API_KEY && 'ANTHROPIC_API_KEY') ||
  (config.llmProvider === 'openrouter' && !(process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY) && 'OPENROUTER_API_KEY') ||
  (config.llmProvider === 'openai' && !process.env.OPENAI_API_KEY && 'OPENAI_API_KEY');
if (missingKey) {
  console.error(`${missingKey} is not set. Put it in apps/api/.env (see .env.example), or run with LLM_PROVIDER=mock for a keyless demo.`);
  process.exit(1);
}
const db = openDb(join(config.dataDir, 'app.db'));
// Sessions past expiry are useless; sweep at start and hourly.
const sweep = () => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
sweep(); setInterval(sweep, 3_600_000).unref();
// Interrupted ingests (server restart) can never finish: mark them failed so the UI doesn't spin forever.
db.prepare(`UPDATE versions SET status='failed', error='Processing was interrupted. Please upload again.' WHERE status='processing'`).run();

createApp(db, makeLLM()).listen(config.port, () => console.log(`API on http://localhost:${config.port}`));
void getEmbedder(); // warm the embedding model so the first upload isn't slow

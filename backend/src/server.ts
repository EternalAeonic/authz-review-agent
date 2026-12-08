import { loadLlmConfig } from './ownership/index.js';
import { createApp } from './routes/app.js';

const port = Number(process.env.PORT ?? 3001);
const storageFile = process.env.STORAGE_FILE;
const llmConfig = loadLlmConfig();

const { app } = createApp({ llmConfig, storageFile });

app.listen(port, () => {
  console.log(`Authz Review API listening on port ${port}`);
});

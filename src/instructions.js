import fs from 'node:fs/promises';
import { config } from './config.js';

let cachedBrowserProtocol;

export async function getBrowserProtocolInstructions() {
  if (cachedBrowserProtocol !== undefined) return cachedBrowserProtocol;

  try {
    cachedBrowserProtocol = await fs.readFile(config.systemPromptPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      cachedBrowserProtocol = '';
    } else {
      throw error;
    }
  }

  return cachedBrowserProtocol.trim();
}

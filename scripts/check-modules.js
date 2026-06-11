#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const projectRoot = path.resolve(import.meta.dirname, '..');
const srcRoot = path.join(projectRoot, 'src');

process.env.CHROME_AUTO_LAUNCH ??= 'false';
process.env.LOG_FORMAT ??= 'none';

async function collectJavaScriptFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectJavaScriptFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }

  return files.sort();
}

async function importModule(filePath) {
  const url = pathToFileURL(filePath).href;
  await import(`${url}?check=${Date.now()}`);
}

const files = await collectJavaScriptFiles(srcRoot);

for (const file of files) {
  try {
    await importModule(file);
  } catch (error) {
    const relative = path.relative(projectRoot, file);
    console.error(`Module import check failed: ${relative}`);
    console.error(error);
    process.exit(1);
  }
}

console.log(`Module import check OK (${files.length} files)`);

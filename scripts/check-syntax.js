#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '..');
const checkedRoots = ['src', 'scripts'];

async function collectJavaScriptFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await collectJavaScriptFiles(fullPath));
    if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
  }

  return files;
}

async function collectFilesFromRoots() {
  const fileGroups = await Promise.all(
    checkedRoots.map((root) => collectJavaScriptFiles(path.join(projectRoot, root)))
  );
  return fileGroups.flat().sort();
}

function checkFile(filePath) {
  const result = spawnSync(process.execPath, ['--check', filePath], {
    cwd: projectRoot,
    encoding: 'utf8'
  });

  if (result.status === 0) return null;

  return {
    filePath,
    stderr: result.stderr,
    stdout: result.stdout,
    status: result.status
  };
}

function printFailure(failure) {
  const relative = path.relative(projectRoot, failure.filePath);
  console.error(`Syntax check failed: ${relative}`);
  if (failure.stdout) console.error(failure.stdout.trimEnd());
  if (failure.stderr) console.error(failure.stderr.trimEnd());
}

const files = await collectFilesFromRoots();
const failures = files.map(checkFile).filter(Boolean);

if (failures.length > 0) {
  failures.forEach(printFailure);
  process.exit(1);
}

console.log(`Syntax check OK (${files.length} files)`);

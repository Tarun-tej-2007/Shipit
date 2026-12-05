import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadLocalEnvFiles,
  parseEnv,
  resolveEnvFileCandidates,
} from '../src/config/env.js';

describe('Environment File Resolution & Production Precedence', () => {
  const tempDirs: string[] = [];

  function createTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipit-env-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves identical api and root .env paths from both src/config and compiled dist/config', () => {
    const repoRoot = createTempWorkspace();
    const srcConfigDir = path.join(repoRoot, 'apps', 'api', 'src', 'config');
    const distConfigDir = path.join(repoRoot, 'apps', 'api', 'dist', 'config');

    const expectedApiEnv = path.join(repoRoot, 'apps', 'api', '.env');
    const expectedRootEnv = path.join(repoRoot, '.env');

    expect(resolveEnvFileCandidates(srcConfigDir)).toEqual([expectedApiEnv, expectedRootEnv]);
    expect(resolveEnvFileCandidates(distConfigDir)).toEqual([expectedApiEnv, expectedRootEnv]);
  });

  it('loads root .env when apps/api/.env is absent, and gives apps/api/.env precedence when present', () => {
    const repoRoot = createTempWorkspace();
    const apiRoot = path.join(repoRoot, 'apps', 'api');
    const distConfigDir = path.join(apiRoot, 'dist', 'config');
    fs.mkdirSync(distConfigDir, { recursive: true });

    fs.writeFileSync(
      path.join(repoRoot, '.env'),
      'API_PORT=4000\nCORS_ORIGIN=http://localhost:5173\n',
      'utf8',
    );
    fs.writeFileSync(path.join(apiRoot, '.env'), 'API_PORT=4100\n', 'utf8');

    const targetEnv: NodeJS.ProcessEnv = {};
    const loaded = loadLocalEnvFiles(distConfigDir, targetEnv);

    expect(loaded).toEqual([path.join(apiRoot, '.env'), path.join(repoRoot, '.env')]);
    expect(targetEnv.API_PORT).toBe('4100');
    expect(targetEnv.CORS_ORIGIN).toBe('http://localhost:5173');
  });

  it('never overrides deployment-supplied env vars and works in production without any .env file', () => {
    const repoRoot = createTempWorkspace();
    const distConfigDir = path.join(repoRoot, 'apps', 'api', 'dist', 'config');
    fs.mkdirSync(distConfigDir, { recursive: true });

    // Even if a stray .env existed, pre-populated deployment env vars must take precedence
    fs.writeFileSync(path.join(repoRoot, '.env'), 'NODE_ENV=development\nAPI_PORT=4000\n', 'utf8');

    const deploymentEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      API_PORT: '8080',
      CORS_ORIGIN: 'https://app.shipit.dev',
      DATABASE_URL: 'postgresql://shipit:pass@db:5432/shipit',
      JWT_ACCESS_SECRET: 'production_secret_key_at_least_32_characters_long',
    };

    loadLocalEnvFiles(distConfigDir, deploymentEnv);
    const parsed = parseEnv(deploymentEnv);

    expect(parsed.NODE_ENV).toBe('production');
    expect(parsed.API_PORT).toBe(8080);
    expect(parsed.isProduction).toBe(true);

    // Also verify zero .env files present works cleanly
    const emptyRoot = createTempWorkspace();
    const emptyDistConfig = path.join(emptyRoot, 'apps', 'api', 'dist', 'config');
    fs.mkdirSync(emptyDistConfig, { recursive: true });

    const loadedEmpty = loadLocalEnvFiles(emptyDistConfig, deploymentEnv);
    expect(loadedEmpty).toEqual([]);
  });
});

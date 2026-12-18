import fs from 'node:fs';
import path from 'node:path';
import type { LinkedInDossier } from './types.js';

const DEFAULT_CACHE_PATH = path.join(process.cwd(), 'data', 'linkedin-cache.json');

export class LinkedInCache {
  private readonly filePath: string;
  private entries: Record<string, { dossier: LinkedInDossier; cachedAt: string }> = {};

  constructor(filePath = DEFAULT_CACHE_PATH) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      this.entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      this.entries = {};
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.entries, null, 2), 'utf8');
    } catch {
      // Ignore write errors
    }
  }

  private normalizeKey(key: string): string {
    return key.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  get(key: string): LinkedInDossier | undefined {
    return this.entries[this.normalizeKey(key)]?.dossier;
  }

  set(key: string, dossier: LinkedInDossier): void {
    this.entries[this.normalizeKey(key)] = {
      dossier,
      cachedAt: new Date().toISOString(),
    };
    this.save();
  }

  delete(key: string): void {
    const normalized = this.normalizeKey(key);
    if (normalized in this.entries) {
      delete this.entries[normalized];
      this.save();
    }
  }
}

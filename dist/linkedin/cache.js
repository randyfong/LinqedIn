import fs from 'node:fs';
import path from 'node:path';
const DEFAULT_CACHE_PATH = path.join(process.cwd(), 'data', 'linkedin-cache.json');
export class LinkedInCache {
    filePath;
    entries = {};
    constructor(filePath = DEFAULT_CACHE_PATH) {
        this.filePath = filePath;
        this.load();
    }
    load() {
        try {
            if (!fs.existsSync(this.filePath))
                return;
            this.entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        }
        catch {
            this.entries = {};
        }
    }
    save() {
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            fs.writeFileSync(this.filePath, JSON.stringify(this.entries, null, 2), 'utf8');
        }
        catch {
            // Ignore write errors
        }
    }
    normalizeKey(key) {
        return key.trim().toLowerCase().replace(/\s+/g, ' ');
    }
    get(key) {
        return this.entries[this.normalizeKey(key)]?.dossier;
    }
    set(key, dossier) {
        this.entries[this.normalizeKey(key)] = {
            dossier,
            cachedAt: new Date().toISOString(),
        };
        this.save();
    }
    delete(key) {
        const normalized = this.normalizeKey(key);
        if (normalized in this.entries) {
            delete this.entries[normalized];
            this.save();
        }
    }
}

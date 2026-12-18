import type { LinkedInDossier } from './types.js';
export declare class LinkedInCache {
    private readonly filePath;
    private entries;
    constructor(filePath?: string);
    private load;
    private save;
    private normalizeKey;
    get(key: string): LinkedInDossier | undefined;
    set(key: string, dossier: LinkedInDossier): void;
    delete(key: string): void;
}

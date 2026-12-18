import 'dotenv/config';
import http from 'node:http';
import { type ChatMessage, type SendMessageResult } from './index.js';
import { extractPersonFromMessage, generateDossier } from './linkedin/analyzer.js';
import { LinkedInCache } from './linkedin/cache.js';
import { lookupLinkedInProfileByUrl, searchLinkedInProfiles } from './linkedin/search.js';
import type { ExtractedPerson, LinkedInCandidate, LinkedInDossier } from './linkedin/types.js';
export interface PeerState {
    person: ExtractedPerson;
    candidates: LinkedInCandidate[];
    rejectedCandidates: string[];
    awaitingSelection: boolean;
    lastDossier?: LinkedInDossier;
}
export interface WebhookAgent {
    sendMessage(peer: string, text: string): Promise<SendMessageResult>;
    handleWebhook(rawBody: string, headers: Record<string, string>): Promise<unknown>;
    ensureContactCards(): Promise<void>;
}
export interface WebhookDependencies {
    cache?: Pick<LinkedInCache, 'get' | 'set' | 'delete'>;
    peerState?: Map<string, PeerState>;
    extractPersonFromMessage?: typeof extractPersonFromMessage;
    generateDossier?: typeof generateDossier;
    lookupLinkedInProfileByUrl?: typeof lookupLinkedInProfileByUrl;
    searchLinkedInProfiles?: typeof searchLinkedInProfiles;
    agent?: WebhookAgent;
}
export declare function fullNameOf(person: ExtractedPerson): string;
export declare function formatCandidateList(candidates: LinkedInCandidate[]): string;
export declare function mergeRefinement(base: ExtractedPerson, refinement: {
    company?: string | null;
    keywords?: string | null;
    rawText: string;
}): ExtractedPerson;
export declare function formatDossierReply(dossier: LinkedInDossier): string;
export declare function isAskingForOptions(text: string): boolean;
export declare function isWrongPersonFeedback(text: string): boolean;
export declare function createMessageHandler(deps: WebhookDependencies & {
    getAgent: () => WebhookAgent;
}): (msg: ChatMessage) => Promise<void>;
export declare function createWebhookServer(agent: Pick<WebhookAgent, 'handleWebhook'>): http.Server;

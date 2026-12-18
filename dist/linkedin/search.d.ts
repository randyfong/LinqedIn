import type { ExtractedPerson, LinkedInCandidate } from './types.js';
/**
 * Lightweight LinkedIn profile search.
 * Supports Apify (APIFY_API_TOKEN), RichAPI (RICHAPI_KEY),
 * or free Gemini Google Search Grounding (GEMINI_API_KEY).
 * Returns up to 3 candidates for disambiguation or high-confidence matching.
 */
export declare function searchLinkedInProfiles(person: ExtractedPerson, excludeCandidates?: string[]): Promise<LinkedInCandidate[]>;
export declare function lookupLinkedInProfileByUrl(linkedinUrl: string): Promise<LinkedInCandidate | null>;

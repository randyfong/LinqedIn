import { type ExtractedPerson, type LinkedInCandidate, type LinkedInDossier, type UserProfile } from './types.js';
export declare function loadUserProfile(profilePath?: string): UserProfile;
export declare function extractPersonFromMessage(messageText: string, previousPerson?: ExtractedPerson): Promise<ExtractedPerson>;
export declare function generateDossier(candidate: LinkedInCandidate, conversationContext: string, userProfile?: UserProfile): Promise<LinkedInDossier>;

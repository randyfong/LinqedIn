import { z } from 'zod';

export const ExtractedPersonSchema = z.object({
  firstName: z.string().describe('First name of the person mentioned'),
  lastName: z.string().describe('Last name of the person mentioned, or empty string if unknown'),
  company: z.string().nullish().describe('Optional company or organization mentioned'),
  keywords: z.string().nullish().describe('Optional role, location, or topic keywords'),
  conversationContext: z.string().describe('Brief summary of why this person was mentioned'),
});

export type ExtractedPerson = z.infer<typeof ExtractedPersonSchema>;

export interface LinkedInCandidate {
  name: string;
  headline: string;
  location?: string;
  company?: string;
  linkedinUrl: string;
  summary?: string;
}

export const HelpAngleSchema = z.object({
  category: z.string().describe('e.g., Client Lead, Technical Peer, Intro, Content, Hiring'),
  reasoning: z.string().describe('Specific overlap between their background and user career goals'),
  confidence: z.number().min(0).max(1),
});

export type HelpAngle = z.infer<typeof HelpAngleSchema>;

export const LinkedInDossierSchema = z.object({
  matchedName: z.string(),
  linkedinUrl: z.string().nullable(),
  headline: z.string(),
  currentCompany: z.string().nullable(),
  matchConfidence: z.preprocess((val) => {
    if (typeof val !== 'string') return 'Ambiguous';
    const norm = val.trim().toLowerCase();
    if (norm === 'high') return 'High';
    if (norm === 'medium') return 'Medium';
    return 'Ambiguous';
  }, z.enum(['High', 'Medium', 'Ambiguous'])),
  disambiguationOptions: z.array(z.string()).default([]),
  howTheyCanHelp: z.array(HelpAngleSchema),
  suggestedLinqReply: z.string(),
});

export type LinkedInDossier = z.infer<typeof LinkedInDossierSchema>;

export interface UserProfile {
  name: string;
  linkedinUrl: string;
  website?: string;
  location: string;
  headline: string;
  affiliations: string[];
  background: string;
  activeProjects: string[];
  careerGoals: string[];
}

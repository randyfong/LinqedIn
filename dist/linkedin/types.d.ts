import { z } from 'zod';
export declare const ExtractedPersonSchema: z.ZodObject<{
    firstName: z.ZodString;
    lastName: z.ZodString;
    company: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    keywords: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    conversationContext: z.ZodString;
}, z.core.$strip>;
export type ExtractedPerson = z.infer<typeof ExtractedPersonSchema>;
export interface LinkedInCandidate {
    name: string;
    headline: string;
    location?: string;
    company?: string;
    linkedinUrl: string;
    summary?: string;
}
export declare const HelpAngleSchema: z.ZodObject<{
    category: z.ZodString;
    reasoning: z.ZodString;
    confidence: z.ZodNumber;
}, z.core.$strip>;
export type HelpAngle = z.infer<typeof HelpAngleSchema>;
export declare const LinkedInDossierSchema: z.ZodObject<{
    matchedName: z.ZodString;
    linkedinUrl: z.ZodNullable<z.ZodString>;
    headline: z.ZodString;
    currentCompany: z.ZodNullable<z.ZodString>;
    matchConfidence: z.ZodPreprocess<z.ZodEnum<{
        High: "High";
        Medium: "Medium";
        Ambiguous: "Ambiguous";
    }>, unknown>;
    disambiguationOptions: z.ZodDefault<z.ZodArray<z.ZodString>>;
    howTheyCanHelp: z.ZodArray<z.ZodObject<{
        category: z.ZodString;
        reasoning: z.ZodString;
        confidence: z.ZodNumber;
    }, z.core.$strip>>;
    suggestedLinqReply: z.ZodString;
}, z.core.$strip>;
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

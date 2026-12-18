import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import {
  ExtractedPersonSchema,
  LinkedInDossierSchema,
  type ExtractedPerson,
  type LinkedInCandidate,
  type LinkedInDossier,
  type UserProfile,
} from './types.js';

const DEFAULT_PROFILE_PATH = path.join(process.cwd(), 'data', 'user-profile.json');
const MODEL_NAME = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in environment');
  }
  return new GoogleGenAI({ apiKey });
}

export function loadUserProfile(profilePath = DEFAULT_PROFILE_PATH): UserProfile {
  try {
    if (fs.existsSync(profilePath)) {
      return JSON.parse(fs.readFileSync(profilePath, 'utf8')) as UserProfile;
    }
  } catch {
    // Fall back to default if unreadable
  }
  return {
    name: 'Randy Fong',
    linkedinUrl: 'https://www.linkedin.com/in/randy-fong-1530545/',
    location: 'San Francisco, California, United States',
    headline: 'Building Apps for Entrepreneurs and Enterprise | iOS & Full Stack AI Agent Developer',
    affiliations: ['Randall Fong Inc'],
    background: 'Senior full-stack, iOS, and AI agent developer and consultant.',
    activeProjects: ['BinPulse', 'MCP / FastMCP tooling'],
    careerGoals: ['Find consulting clients, technical peers, and full/part-time/contract roles'],
  };
}

export async function extractPersonFromMessage(
  messageText: string,
  previousPerson?: ExtractedPerson,
): Promise<ExtractedPerson> {
  const ai = getClient();
  const prevFullName = previousPerson
    ? `${previousPerson.firstName} ${previousPerson.lastName}`.trim()
    : '';
  const prevHint = prevFullName
    ? `\nPreviously discussed person: "${prevFullName}".
If the message is a follow-up giving more details about ${prevFullName} (such as location, city/region, company, or role) WITHOUT naming a different person, return empty strings for "firstName" and "lastName", and put only the concise extracted search terms (e.g., "San Francisco Bay Area", "Software Engineer") into "keywords" and any company name into "company".
If the message names or asks about a different person, handle, or target (even an unusual name or nickname), extract that new name into "firstName" and "lastName" instead.`
    : '';

  const prompt = `Extract the person's name and any search context (company, location, role, or keywords) from this incoming message.
Message: "${messageText}"${prevHint}

Return ONLY valid JSON matching:
{
  "firstName": string,
  "lastName": string,
  "company": string | undefined,
  "keywords": string | undefined,
  "conversationContext": string
}`;

  const response = await ai.models.generateContent({
    model: MODEL_NAME,
    contents: prompt,
    config: { responseMimeType: 'application/json' },
  });

  const raw = JSON.parse(response.text ?? '{}') as Record<string, unknown>;
  return ExtractedPersonSchema.parse({
    firstName: typeof raw.firstName === 'string' ? raw.firstName : '',
    lastName: typeof raw.lastName === 'string' ? raw.lastName : '',
    company: typeof raw.company === 'string' ? raw.company : undefined,
    keywords: typeof raw.keywords === 'string' ? raw.keywords : undefined,
    conversationContext: typeof raw.conversationContext === 'string' ? raw.conversationContext : '',
  });
}

export async function generateDossier(
  candidate: LinkedInCandidate,
  conversationContext: string,
  userProfile: UserProfile = loadUserProfile(),
): Promise<LinkedInDossier> {
  const ai = getClient();
  const prompt = `You are a career-networking assistant for ${userProfile.name}.

User Profile & Career Goals:
- Headline: ${userProfile.headline}
- Location: ${userProfile.location}
- Background: ${userProfile.background}
- Active Projects: ${userProfile.activeProjects.join(', ')}
- Career Goals: ${userProfile.careerGoals.join('; ')}

Target Contact (from LinkedIn):
- Name: ${candidate.name}
- Headline: ${candidate.headline}
- Company: ${candidate.company ?? 'Unknown'}
- Location: ${candidate.location ?? 'Unknown'}
- LinkedIn URL: ${candidate.linkedinUrl}
- Summary: ${candidate.summary ?? 'N/A'}
- Conversation Context: ${conversationContext}

Evaluate how this person can help ${userProfile.name} achieve their career goals. Provide exactly 3 concrete, pragmatic collaboration/help angles and a tailored, concise suggested outreach reply.
For each angle's "reasoning", be specific and actionable: state the exact overlap (e.g., specific product, team, or technical domain) and the concrete next step or ask (e.g., demoing a specific tool, pitching a specific integration, asking for an intro to a specific team/role), rather than generic statements like "can advise" or "is well-positioned to connect".

Return ONLY valid JSON matching:
{
  "matchedName": string,
  "linkedinUrl": string | null,
  "headline": string,
  "currentCompany": string | null,
  "matchConfidence": "High" | "Medium" | "Ambiguous",
  "disambiguationOptions": string[],
  "howTheyCanHelp": [
    { "category": string, "reasoning": string, "confidence": number }
  ],
  "suggestedLinqReply": string
}`;

  const response = await ai.models.generateContent({
    model: MODEL_NAME,
    contents: prompt,
    config: { responseMimeType: 'application/json' },
  });

  const raw = JSON.parse(response.text ?? '{}');
  return LinkedInDossierSchema.parse(raw);
}

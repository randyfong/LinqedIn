import { GoogleGenAI } from '@google/genai';
import type { ExtractedPerson, LinkedInCandidate } from './types.js';

/**
 * Lightweight LinkedIn profile search.
 * Supports Apify (APIFY_API_TOKEN), RichAPI (RICHAPI_KEY),
 * or free Gemini Google Search Grounding (GEMINI_API_KEY).
 * Returns up to 3 candidates for disambiguation or high-confidence matching.
 */
export async function searchLinkedInProfiles(
  person: ExtractedPerson,
  excludeCandidates: string[] = [],
): Promise<LinkedInCandidate[]> {
  const fullName = `${person.firstName} ${person.lastName}`.trim();
  if (!fullName) return [];

  const apifyToken = process.env.APIFY_API_TOKEN;
  if (apifyToken) {
    return searchViaApify(person, apifyToken);
  }

  const richApiKey = process.env.RICHAPI_KEY;
  if (richApiKey) {
    return searchViaRichApi(person, richApiKey);
  }

  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    return searchViaGeminiGrounding(person, geminiKey, excludeCandidates);
  }

  console.warn('[linkedin-search] No search or GEMINI_API_KEY configured.');
  return [];
}

async function searchViaGeminiGrounding(
  person: ExtractedPerson,
  apiKey: string,
  excludeCandidates: string[] = [],
): Promise<LinkedInCandidate[]> {
  const ai = new GoogleGenAI({ apiKey });
  const fullName = `${person.firstName} ${person.lastName}`.trim();
  const extra = [person.company, person.keywords].filter(Boolean).join(' ');
  const query = `${fullName} ${extra} LinkedIn`.trim();
  const excludeClause =
    excludeCandidates.length > 0
      ? `\nExclude these previously rejected profiles: ${excludeCandidates.join('; ')}`
      : '';

  const response = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
    contents: `Search for: ${query}
Find up to 3 distinct people matching "${fullName}"${extra ? ` (${extra})` : ''} who have LinkedIn profiles or public professional profiles.${excludeClause}
Return a JSON array of objects with fields:
- "name": string
- "headline": string (role/title)
- "company": string | null
- "location": string | null
- "linkedinUrl": string (the linkedin.com/in/... URL if found, otherwise "")
- "summary": string | null (brief background from search results)

Return ONLY a valid JSON array, no markdown fences.`,
    config: {
      tools: [{ googleSearch: {} }],
    },
  });

  const text = (response.text ?? '[]')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.warn('[linkedin-search] Failed to parse Gemini grounding response as JSON:', text);
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  return parsed.slice(0, 3).map((item: Record<string, any>) => ({
    name: item.name ?? fullName,
    headline: item.headline ?? '',
    company: item.company ?? undefined,
    location: item.location ?? undefined,
    linkedinUrl: item.linkedinUrl ?? '',
    summary: item.summary ?? undefined,
  }));
}

async function fetchLinkedInOpenGraph(
  linkedinUrl: string,
): Promise<LinkedInCandidate | null> {
  try {
    const res = await fetch(linkedinUrl, {
      headers: { 'User-Agent': 'facebookexternalhit/1.1' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const ogTitle = html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i)?.[1]
      ?? html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
    const ogDesc = html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/i)?.[1];

    if (!ogTitle) return null;
    const cleanTitle = ogTitle.replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
    const [namePart, ...headlineParts] = cleanTitle.split(' - ');
    const name = namePart?.trim();
    if (!name || name.toLowerCase() === 'linkedin') return null;

    const headline = headlineParts.join(' - ').trim();
    const locationMatch = ogDesc?.match(/Location:\s*([^·]+)/i)?.[1]?.trim();

    return {
      name,
      headline: headline || 'LinkedIn Profile',
      location: locationMatch,
      linkedinUrl,
      summary: ogDesc?.trim(),
    };
  } catch {
    return null;
  }
}

export async function lookupLinkedInProfileByUrl(
  linkedinUrl: string,
): Promise<LinkedInCandidate | null> {
  return fetchLinkedInOpenGraph(linkedinUrl);
}

async function searchViaApify(
  person: ExtractedPerson,
  token: string,
): Promise<LinkedInCandidate[]> {
  const query = [person.firstName, person.lastName, person.company, person.keywords]
    .filter(Boolean)
    .join(' ');

  const res = await fetch(
    `https://api.apify.com/v2/acts/harvestapi~linkedin-profile-search/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchQuery: query,
        maxItems: 3,
      }),
    },
  );

  if (!res.ok) {
    throw new Error(`Apify search failed (${res.status}): ${await res.text()}`);
  }

  const items = (await res.json()) as Array<Record<string, any>>;
  return items.slice(0, 3).map((item) => ({
    name: item.fullName ?? (`${item.firstName ?? ''} ${item.lastName ?? ''}`.trim() || 'Unknown'),
    headline: item.headline ?? item.title ?? '',
    location: item.location ?? undefined,
    company: item.companyName ?? item.currentCompany ?? undefined,
    linkedinUrl: item.linkedinUrl ?? item.profileUrl ?? '',
    summary: item.summary ?? item.about ?? undefined,
  }));
}

async function searchViaRichApi(
  person: ExtractedPerson,
  apiKey: string,
): Promise<LinkedInCandidate[]> {
  const res = await fetch('https://api.richapi.io/api/v1/profile_search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      first_name: person.firstName,
      last_name: person.lastName,
      company: person.company,
      limit: 3,
    }),
  });

  if (!res.ok) {
    throw new Error(`RichAPI search failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as { results?: Array<Record<string, any>> };
  return (data.results ?? []).slice(0, 3).map((item) => ({
    name: item.full_name ?? `${person.firstName} ${person.lastName}`.trim(),
    headline: item.headline ?? '',
    location: item.location ?? undefined,
    company: item.company ?? undefined,
    linkedinUrl: item.linkedin_url ?? '',
    summary: item.summary ?? undefined,
  }));
}

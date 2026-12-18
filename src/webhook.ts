import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { LinqAgent, type ChatMessage, type SendMessageResult } from './index.js';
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

export function fullNameOf(person: ExtractedPerson): string {
  return `${person.firstName} ${person.lastName}`.trim();
}

export function formatCandidateList(candidates: LinkedInCandidate[]): string {
  return candidates
    .map((c, i) => `${i + 1}. ${c.name} — ${c.headline}${c.location ? ` (${c.location})` : ''}`)
    .join('\n');
}

export function mergeRefinement(
  base: ExtractedPerson,
  refinement: { company?: string | null; keywords?: string | null; rawText: string },
): ExtractedPerson {
  const addedKeywords = refinement.keywords?.trim() || (!refinement.company ? refinement.rawText : '');
  const mergedKeywords = [base.keywords, addedKeywords].filter(Boolean).join(' ').trim();
  return {
    ...base,
    company: refinement.company?.trim() || base.company,
    keywords: mergedKeywords || undefined,
    conversationContext: `${base.conversationContext}\nRefinement: ${refinement.rawText}`.trim(),
  };
}

export function formatDossierReply(dossier: LinkedInDossier): string {
  const angles = dossier.howTheyCanHelp
    .slice(0, 3)
    .map((a, i) => `${i + 1}. [${a.category}] ${a.reasoning}`)
    .join('\n\n');

  return [
    `*${dossier.matchedName}*`,
    dossier.headline,
    dossier.linkedinUrl ? `LinkedIn: ${dossier.linkedinUrl}` : null,
    '',
    'How they can help:',
    angles,
    '',
    'Suggested outreach:',
    `"${dossier.suggestedLinqReply}"`,
    '',
    'Wrong person? Reply with their LinkedIn profile link (linkedin.com/in/...).',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

export function isAskingForOptions(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(options|profiles|list|matches|candidates)\b/.test(lower) &&
    /\b(show|what|see|give|other|more|available)\b/.test(lower)
  );
}

export function isWrongPersonFeedback(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('wrong person') ||
    lower.includes('wrong profile') ||
    lower.includes('wrong one') ||
    lower.includes('not the right') ||
    lower.includes('none of these') ||
    lower.includes('none of those') ||
    lower.includes('not any of') ||
    lower.includes('neither') ||
    lower.includes("doesn't match") ||
    lower.includes('does not match') ||
    lower.includes("doesn't seem to match") ||
    lower.includes("that's not") ||
    lower.includes('not him') ||
    lower.includes('not her') ||
    lower.includes('different person')
  );
}

export function createMessageHandler(deps: WebhookDependencies & { getAgent: () => WebhookAgent }) {
  const cache = deps.cache ?? new LinkedInCache();
  const peerState = deps.peerState ?? new Map<string, PeerState>();
  const extractPerson = deps.extractPersonFromMessage ?? extractPersonFromMessage;
  const buildDossier = deps.generateDossier ?? generateDossier;
  const lookupByUrl = deps.lookupLinkedInProfileByUrl ?? lookupLinkedInProfileByUrl;
  const searchProfiles = deps.searchLinkedInProfiles ?? searchLinkedInProfiles;

  async function sendDossier(
    peer: string,
    state: PeerState,
    candidate: LinkedInCandidate,
    cacheKey: string,
  ): Promise<void> {
    const agent = deps.getAgent();
    const dossier = await buildDossier(candidate, state.person.conversationContext);
    state.awaitingSelection = false;
    state.lastDossier = dossier;
    peerState.set(peer, state);
    cache.set(cacheKey, dossier);
    const result = await agent.sendMessage(peer, formatDossierReply(dossier));
    if (!result.ok) {
      console.error(`[outbound error] ${result.status}: ${result.error}`);
    }
  }

  async function searchAndRespond(
    peer: string,
    state: PeerState,
    options: { forceList?: boolean; refinementLabel?: string } = {},
  ): Promise<void> {
    const agent = deps.getAgent();
    const fullName = fullNameOf(state.person);
    const candidates = await searchProfiles(state.person, state.rejectedCandidates);

    if (candidates.length === 0) {
      state.candidates = [];
      state.awaitingSelection = false;
      peerState.set(peer, state);
      const suffix = options.refinementLabel ? ` matching "${options.refinementLabel}"` : '';
      await agent.sendMessage(peer, `No LinkedIn profiles found for "${fullName}"${suffix}.`);
      return;
    }

    state.candidates = candidates;
    if (candidates.length > 1 || options.forceList) {
      state.awaitingSelection = true;
      peerState.set(peer, state);
      await agent.sendMessage(
        peer,
        `Multiple matches found for "${fullName}". Reply with a number to pick:\n${formatCandidateList(candidates)}`,
      );
      return;
    }

    await sendDossier(peer, state, candidates[0], fullName);
  }

  return async (msg: ChatMessage): Promise<void> => {
    const agent = deps.getAgent();
    console.log(`[inbound] ${msg.peer}: ${msg.text}`);
    if (msg.peer === 'Unknown') {
      console.warn('[outbound skipped] missing sender handle on inbound message');
      return;
    }

    const trimmed = msg.text.trim();
    const state = peerState.get(msg.peer);

    try {
      if (state?.awaitingSelection && /^[1-9]$/.test(trimmed)) {
        const idx = Number(trimmed) - 1;
        const selected = state.candidates[idx];
        if (selected) {
          await sendDossier(msg.peer, state, selected, selected.name);
          return;
        }
      }
      const urlMatch = trimmed.match(/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[^\s/?#]+/i);
      if (urlMatch) {
        if (state) state.awaitingSelection = false;
        const rawUrl = urlMatch[0];
        const linkedinUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
        const slug = linkedinUrl.split('/in/')[1]?.replace(/\/.*$/, '') ?? '';
        const slugWords = slug.replace(/[-_]+/g, ' ').replace(/\b[0-9a-f]{6,}\b/gi, '').trim();
        const candidate = (await lookupByUrl(linkedinUrl)) ?? {
          name: slugWords || slug || 'LinkedIn Profile',
          headline: 'LinkedIn Profile',
          linkedinUrl,
        };
        const dossier = await buildDossier(candidate, trimmed);
        cache.set(candidate.name, dossier);
        const result = await agent.sendMessage(msg.peer, formatDossierReply(dossier));
        if (!result.ok) {
          console.error(`[outbound error] ${result.status}: ${result.error}`);
        }
        return;
      }

      if (isWrongPersonFeedback(trimmed)) {
        if (state) {
          const fullName = fullNameOf(state.person);
          cache.delete(fullName);
          if (state.lastDossier) {
            cache.delete(state.lastDossier.matchedName);
            state.rejectedCandidates.push(
              `${state.lastDossier.matchedName}${state.lastDossier.linkedinUrl ? ` (${state.lastDossier.linkedinUrl})` : ''}`,
            );
          } else if (state.candidates.length > 0) {
            for (const c of state.candidates) {
              state.rejectedCandidates.push(`${c.name}${c.linkedinUrl ? ` (${c.linkedinUrl})` : ''}`);
            }
          }
          state.awaitingSelection = false;
          state.lastDossier = undefined;
          peerState.set(msg.peer, state);
          await agent.sendMessage(
            msg.peer,
            `Got it — reply with any extra details for ${fullName} (like location, company, or role) or their LinkedIn profile link (linkedin.com/in/...).`,
          );
          return;
        }
        await agent.sendMessage(
          msg.peer,
          'Got it — please send the LinkedIn profile link (linkedin.com/in/...) for the person you’re looking for, or more information to help identify them.',
        );
        return;
      }

      if (state && isAskingForOptions(trimmed)) {
        await searchAndRespond(msg.peer, state, { forceList: true });
        return;
      }

      const person = await extractPerson(trimmed, state?.person);
      const fullName = fullNameOf(person);
      if (!fullName) {
        const isRefiningPrevious =
          state !== undefined &&
          (Boolean(person.company || person.keywords) ||
            (state.awaitingSelection && /^\d+$/.test(trimmed)) ||
            (state.rejectedCandidates.length > 0 && !state.lastDossier));
        if (isRefiningPrevious) {
          state.person = mergeRefinement(state.person, {
            company: person.company,
            keywords: person.keywords,
            rawText: trimmed,
          });
          await searchAndRespond(msg.peer, state, { refinementLabel: trimmed });
          return;
        }

        await agent.sendMessage(
          msg.peer,
          'Send me a person’s name (and optional company or context) or a LinkedIn profile link, and I’ll look up how they can help your career goals.',
        );
        return;
      }

      const isSamePersonAsState =
        state !== undefined && fullNameOf(state.person).toLowerCase() === fullName.toLowerCase();

      if (isSamePersonAsState && (person.company || person.keywords)) {
        state.person = mergeRefinement(state.person, {
          company: person.company,
          keywords: person.keywords,
          rawText: trimmed,
        });
        await searchAndRespond(msg.peer, state, { refinementLabel: trimmed });
        return;
      }

      const nextState: PeerState = {
        person,
        candidates: [],
        rejectedCandidates: isSamePersonAsState ? state.rejectedCandidates : [],
        awaitingSelection: false,
      };

      if (!person.company && !person.keywords && nextState.rejectedCandidates.length === 0) {
        const cached = cache.get(fullName);
        if (cached) {
          nextState.lastDossier = cached;
          peerState.set(msg.peer, nextState);
          await agent.sendMessage(msg.peer, formatDossierReply(cached));
          return;
        }
      }

      await searchAndRespond(msg.peer, nextState);
    } catch (err) {
      console.error('[linkedin-agent error]', err);
      await agent.sendMessage(
        msg.peer,
        'Send me a person’s name (and optional company or context) or a LinkedIn profile link, and I’ll look up how they can help your career goals.',
      );
    }
  };
}

export function createWebhookServer(agent: Pick<WebhookAgent, 'handleWebhook'>): http.Server {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/webhook') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', async () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }

        try {
          await agent.handleWebhook(rawBody, headers);
          res.writeHead(200);
          res.end('OK');
        } catch (err) {
          console.error('[webhook error]', err);
          res.writeHead(400);
          res.end('invalid signature or payload');
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });
}

function isMainModule(): boolean {
  if (typeof process.argv[1] !== 'string') return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const port = Number(process.env.PORT ?? 3000);
  let agent: LinqAgent;
  const onMessage = createMessageHandler({ getAgent: () => agent });
  agent = new LinqAgent({ onMessage });
  const server = createWebhookServer(agent);

  server.listen(port, () => {
    console.log(`Linq LinkedIn agent webhook listening on http://localhost:${port}/webhook`);
    void agent.ensureContactCards();
  });
}

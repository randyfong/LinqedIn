import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { ChatMessage, SendMessageResult } from '../src/index.js';
import type { ExtractedPerson, LinkedInCandidate, LinkedInDossier } from '../src/linkedin/types.js';
import {
  createMessageHandler,
  createWebhookServer,
  formatCandidateList,
  formatDossierReply,
  fullNameOf,
  isAskingForOptions,
  isWrongPersonFeedback,
  mergeRefinement,
  type PeerState,
  type WebhookAgent,
} from '../src/webhook.js';

function makeCandidate(overrides: Partial<LinkedInCandidate> = {}): LinkedInCandidate {
  return {
    name: 'Jane Doe',
    headline: 'VP of Engineering at Acme',
    location: 'San Francisco, CA',
    company: 'Acme',
    linkedinUrl: 'https://www.linkedin.com/in/janedoe',
    ...overrides,
  };
}

function makeDossier(overrides: Partial<LinkedInDossier> = {}): LinkedInDossier {
  return {
    matchedName: 'Jane Doe',
    linkedinUrl: 'https://www.linkedin.com/in/janedoe',
    headline: 'VP of Engineering at Acme',
    currentCompany: 'Acme',
    matchConfidence: 'High',
    disambiguationOptions: [],
    howTheyCanHelp: [
      { category: 'Hiring', reasoning: 'Leads engineering hiring at Acme.', confidence: 0.9 },
      { category: 'Intro', reasoning: 'Connected to AI infra founders.', confidence: 0.8 },
    ],
    suggestedLinqReply: 'Hey Jane, would love to connect about AI infra.',
    ...overrides,
  };
}

function makeMessage(text: string, peer = '+14155550100'): ChatMessage {
  return {
    id: 'msg-1',
    direction: 'inbound',
    peer,
    text,
    timestamp: '2026-01-01T00:00:00.000Z',
  };
}

function createMockCache() {
  const store = new Map<string, LinkedInDossier>();
  const deletedKeys: string[] = [];
  const normalize = (k: string) => k.trim().toLowerCase().replace(/\s+/g, ' ');
  return {
    store,
    deletedKeys,
    get(key: string) {
      return store.get(normalize(key));
    },
    set(key: string, dossier: LinkedInDossier) {
      store.set(normalize(key), dossier);
    },
    delete(key: string) {
      deletedKeys.push(key);
      store.delete(normalize(key));
    },
  };
}

function createMockAgent(sendResult: SendMessageResult = { ok: true, status: 200 }) {
  const sent: Array<{ peer: string; text: string }> = [];
  const webhookCalls: Array<{ rawBody: string; headers: Record<string, string> }> = [];
  let webhookError: Error | null = null;

  const agent: WebhookAgent = {
    async sendMessage(peer: string, text: string) {
      sent.push({ peer, text });
      return sendResult;
    },
    async handleWebhook(rawBody: string, headers: Record<string, string>) {
      webhookCalls.push({ rawBody, headers });
      if (webhookError) throw webhookError;
    },
    async ensureContactCards() {},
  };

  return {
    agent,
    sent,
    webhookCalls,
    setWebhookError(err: Error | null) {
      webhookError = err;
    },
  };
}

describe('webhook pure helpers', () => {
  it('fullNameOf formats first and last name and trims whitespace', () => {
    assert.equal(
      fullNameOf({ firstName: 'Jane', lastName: 'Doe', conversationContext: '' }),
      'Jane Doe',
    );
    assert.equal(
      fullNameOf({ firstName: 'Jane', lastName: '', conversationContext: '' }),
      'Jane',
    );
    assert.equal(
      fullNameOf({ firstName: '', lastName: '', conversationContext: '' }),
      '',
    );
  });

  it('formatCandidateList formats 1-based list with optional location', () => {
    const formatted = formatCandidateList([
      makeCandidate({ name: 'Alice Smith', headline: 'CTO', location: 'NYC' }),
      makeCandidate({ name: 'Bob Jones', headline: 'PM', location: undefined }),
    ]);
    assert.equal(formatted, '1. Alice Smith — CTO (NYC)\n2. Bob Jones — PM');
  });

  it('mergeRefinement merges company, keywords, and rawText fallback properly', () => {
    const base: ExtractedPerson = {
      firstName: 'Jane',
      lastName: 'Doe',
      company: 'Acme',
      keywords: 'AI',
      conversationContext: 'Met at conference',
    };

    const withKeywords = mergeRefinement(base, {
      company: null,
      keywords: 'San Francisco',
      rawText: 'she is in San Francisco',
    });
    assert.equal(withKeywords.company, 'Acme');
    assert.equal(withKeywords.keywords, 'AI San Francisco');
    assert.equal(
      withKeywords.conversationContext,
      'Met at conference\nRefinement: she is in San Francisco',
    );

    const withCompanyOnly = mergeRefinement(base, {
      company: 'BetaCorp',
      keywords: null,
      rawText: 'works at BetaCorp',
    });
    assert.equal(withCompanyOnly.company, 'BetaCorp');
    assert.equal(withCompanyOnly.keywords, 'AI');

    const withRawFallback = mergeRefinement(base, {
      company: null,
      keywords: null,
      rawText: 'robotics',
    });
    assert.equal(withRawFallback.keywords, 'AI robotics');
  });

  it('formatDossierReply formats up to 3 help angles and omits null linkedinUrl', () => {
    const dossier = makeDossier({
      linkedinUrl: null,
      howTheyCanHelp: [
        { category: 'A', reasoning: 'Reason 1', confidence: 0.9 },
        { category: 'B', reasoning: 'Reason 2', confidence: 0.8 },
        { category: 'C', reasoning: 'Reason 3', confidence: 0.7 },
        { category: 'D', reasoning: 'Reason 4', confidence: 0.6 },
      ],
    });
    const reply = formatDossierReply(dossier);
    assert.match(reply, /^\*Jane Doe\*/);
    assert.doesNotMatch(reply, /LinkedIn:/);
    assert.match(reply, /1\. \[A\] Reason 1/);
    assert.match(reply, /3\. \[C\] Reason 3/);
    assert.doesNotMatch(reply, /Reason 4/);
    assert.match(reply, /Suggested outreach:\n"Hey Jane, would love to connect about AI infra\."/);
    assert.match(reply, /Wrong person\? Reply with their LinkedIn profile link/);
  });

  it('isAskingForOptions requires both an option noun and an action verb', () => {
    assert.equal(isAskingForOptions('Show me other options'), true);
    assert.equal(isAskingForOptions('What profiles are available?'), true);
    assert.equal(isAskingForOptions('Give me the list of candidates'), true);
    assert.equal(isAskingForOptions('Can I see more matches?'), true);
    assert.equal(isAskingForOptions('options'), false);
    assert.equal(isAskingForOptions('show me'), false);
    assert.equal(isAskingForOptions('Jane Doe at Acme'), false);
  });

  it('isWrongPersonFeedback detects all supported negative feedback phrases', () => {
    const positives = [
      'Wrong person',
      'that is the WRONG PROFILE',
      'wrong one',
      'not the right guy',
      'none of these match',
      'none of those',
      'not any of them',
      'neither of them',
      "doesn't match who I mean",
      'does not match',
      "doesn't seem to match",
      "that's not him",
      'not him',
      'not her',
      'different person altogether',
    ];
    for (const phrase of positives) {
      assert.equal(isWrongPersonFeedback(phrase), true, `Expected true for: ${phrase}`);
    }
    assert.equal(isWrongPersonFeedback('Tell me more about Jane Doe'), false);
  });
});

describe('createMessageHandler', () => {
  it('ignores messages from Unknown peer', async () => {
    const mockAgent = createMockAgent();
    let extractCalled = false;
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
      extractPersonFromMessage: async () => {
        extractCalled = true;
        return { firstName: '', lastName: '', conversationContext: '' };
      },
    });

    await handler(makeMessage('Jane Doe', 'Unknown'));
    assert.equal(extractCalled, false);
    assert.equal(mockAgent.sent.length, 0);
  });

  it('sends onboarding prompt when no person is extracted and no prior state exists', async () => {
    const mockAgent = createMockAgent();
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
      extractPersonFromMessage: async () => ({
        firstName: '',
        lastName: '',
        conversationContext: 'greeting',
      }),
    });

    await handler(makeMessage('hello there'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Send me a person’s name/);
  });

  it('searches, generates dossier, caches, and sends reply for a single match', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    const peerState = new Map<string, PeerState>();
    const candidate = makeCandidate();
    const dossier = makeDossier();

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState,
      extractPersonFromMessage: async () => ({
        firstName: 'Jane',
        lastName: 'Doe',
        conversationContext: 'Look up Jane Doe',
      }),
      searchLinkedInProfiles: async () => [candidate],
      generateDossier: async () => dossier,
    });

    await handler(makeMessage('Look up Jane Doe'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /\*Jane Doe\*/);
    assert.ok(cache.get('Jane Doe'));
    const saved = peerState.get('+14155550100');
    assert.equal(saved?.awaitingSelection, false);
    assert.equal(saved?.lastDossier?.matchedName, 'Jane Doe');
  });

  it('handles outbound send failure gracefully without throwing', async () => {
    const mockAgent = createMockAgent({ ok: false, status: 500, error: 'Downstream error' });
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
      extractPersonFromMessage: async () => ({
        firstName: 'Jane',
        lastName: 'Doe',
        conversationContext: 'Look up Jane Doe',
      }),
      searchLinkedInProfiles: async () => [makeCandidate()],
      generateDossier: async () => makeDossier(),
    });

    await assert.doesNotReject(() => handler(makeMessage('Jane Doe')));
    assert.equal(mockAgent.sent.length, 1);
  });

  it('sends numbered list when multiple candidates are found and handles numeric selection', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    const peerState = new Map<string, PeerState>();
    const c1 = makeCandidate({ name: 'Jane Doe', headline: 'VP Eng', location: 'SF' });
    const c2 = makeCandidate({
      name: 'Jane Doe',
      headline: 'Product Designer',
      location: 'NY',
      linkedinUrl: 'https://www.linkedin.com/in/janedoe-design',
    });

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState,
      extractPersonFromMessage: async () => ({
        firstName: 'Jane',
        lastName: 'Doe',
        conversationContext: 'Jane Doe',
      }),
      searchLinkedInProfiles: async () => [c1, c2],
      generateDossier: async (cand) => makeDossier({ headline: cand.headline, linkedinUrl: cand.linkedinUrl }),
    });

    await handler(makeMessage('Jane Doe'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Multiple matches found for "Jane Doe"/);
    assert.match(mockAgent.sent[0].text, /1\. Jane Doe — VP Eng \(SF\)/);
    assert.match(mockAgent.sent[0].text, /2\. Jane Doe — Product Designer \(NY\)/);
    assert.equal(peerState.get('+14155550100')?.awaitingSelection, true);

    await handler(makeMessage('2'));
    assert.equal(mockAgent.sent.length, 2);
    assert.match(mockAgent.sent[1].text, /Product Designer/);
    assert.equal(peerState.get('+14155550100')?.awaitingSelection, false);
  });

  it('falls through when numeric reply is out of range during awaitingSelection', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: 'initial' },
          candidates: [makeCandidate()],
          rejectedCandidates: [],
          awaitingSelection: true,
        },
      ],
    ]);

    let extractCalled = false;
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      extractPersonFromMessage: async () => {
        extractCalled = true;
        return { firstName: '', lastName: '', conversationContext: '' };
      },
      searchLinkedInProfiles: async () => [],
    });

    await handler(makeMessage('9'));
    assert.equal(extractCalled, true);
    assert.match(mockAgent.sent[0].text, /No LinkedIn profiles found for "Jane Doe" matching "9"\./);
  });

  it('returns cached dossier when name matches without company/keywords/rejections', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    cache.set('Jane Doe', makeDossier());
    let searchCalled = false;

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState: new Map(),
      extractPersonFromMessage: async () => ({
        firstName: 'Jane',
        lastName: 'Doe',
        conversationContext: 'Jane Doe',
      }),
      searchLinkedInProfiles: async () => {
        searchCalled = true;
        return [];
      },
    });

    await handler(makeMessage('Jane Doe'));
    assert.equal(searchCalled, false);
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /\*Jane Doe\*/);
  });

  it('bypasses cache when company or keywords are provided', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    cache.set('Jane Doe', makeDossier());
    let searchCalled = false;

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState: new Map(),
      extractPersonFromMessage: async () => ({
        firstName: 'Jane',
        lastName: 'Doe',
        company: 'Stripe',
        conversationContext: 'Jane Doe at Stripe',
      }),
      searchLinkedInProfiles: async () => {
        searchCalled = true;
        return [];
      },
    });

    await handler(makeMessage('Jane Doe at Stripe'));
    assert.equal(searchCalled, true);
    assert.match(mockAgent.sent[0].text, /No LinkedIn profiles found for "Jane Doe"\./);
  });

  it('handles direct LinkedIn URL with lookup hit and clears awaitingSelection', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: '' },
          candidates: [],
          rejectedCandidates: [],
          awaitingSelection: true,
        },
      ],
    ]);

    let lookedUpUrl = '';
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState,
      lookupLinkedInProfileByUrl: async (url) => {
        lookedUpUrl = url;
        return makeCandidate({ name: 'Jane LookedUp', linkedinUrl: url });
      },
      generateDossier: async (cand) => makeDossier({ matchedName: cand.name, linkedinUrl: cand.linkedinUrl }),
    });

    await handler(makeMessage('Check linkedin.com/in/jane-doe-1234abcd?trk=share'));
    assert.equal(lookedUpUrl, 'https://linkedin.com/in/jane-doe-1234abcd');
    assert.equal(peerState.get('+14155550100')?.awaitingSelection, false);
    assert.ok(cache.get('Jane LookedUp'));
    assert.match(mockAgent.sent[0].text, /\*Jane LookedUp\*/);
  });

  it('handles direct LinkedIn URL fallback when lookup returns null', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    let passedCandidate: LinkedInCandidate | undefined;

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState: new Map(),
      lookupLinkedInProfileByUrl: async () => null,
      generateDossier: async (cand) => {
        passedCandidate = cand;
        return makeDossier({ matchedName: cand.name, linkedinUrl: cand.linkedinUrl });
      },
    });

    await handler(makeMessage('https://www.linkedin.com/in/john-smith-a1b2c3d4'));
    assert.equal(passedCandidate?.name, 'john smith');
    assert.equal(passedCandidate?.headline, 'LinkedIn Profile');
    assert.equal(passedCandidate?.linkedinUrl, 'https://www.linkedin.com/in/john-smith-a1b2c3d4');
    assert.match(mockAgent.sent[0].text, /\*john smith\*/);
  });

  it('handles wrong person feedback without prior state', async () => {
    const mockAgent = createMockAgent();
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
    });

    await handler(makeMessage('wrong person'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /LinkedIn profile link.*more information/i);
  });

  it('handles wrong person feedback with prior state and lastDossier', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    cache.set('Jane Doe', makeDossier({ matchedName: 'Jane A. Doe' }));
    cache.set('Jane A. Doe', makeDossier({ matchedName: 'Jane A. Doe' }));

    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: '' },
          candidates: [makeCandidate()],
          rejectedCandidates: [],
          awaitingSelection: true,
          lastDossier: makeDossier({
            matchedName: 'Jane A. Doe',
            linkedinUrl: 'https://www.linkedin.com/in/jane-a-doe',
          }),
        },
      ],
    ]);

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState,
    });

    await handler(makeMessage("That's not her"));
    assert.deepEqual(cache.deletedKeys, ['Jane Doe', 'Jane A. Doe']);
    const updated = peerState.get('+14155550100');
    assert.equal(updated?.awaitingSelection, false);
    assert.equal(updated?.lastDossier, undefined);
    assert.deepEqual(updated?.rejectedCandidates, [
      'Jane A. Doe (https://www.linkedin.com/in/jane-a-doe)',
    ]);
    assert.match(mockAgent.sent[0].text, /reply with any extra details for Jane Doe/);
  });

  it('handles wrong person feedback with candidates list when no lastDossier exists', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: '' },
          candidates: [
            makeCandidate({ name: 'Jane 1', linkedinUrl: 'https://linkedin.com/in/j1' }),
            makeCandidate({ name: 'Jane 2', linkedinUrl: 'https://linkedin.com/in/j2' }),
          ],
          rejectedCandidates: [],
          awaitingSelection: true,
        },
      ],
    ]);

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
    });

    await handler(makeMessage('none of these'));
    assert.deepEqual(peerState.get('+14155550100')?.rejectedCandidates, [
      'Jane 1 (https://linkedin.com/in/j1)',
      'Jane 2 (https://linkedin.com/in/j2)',
    ]);
  });

  it('forces candidate list when user asks for options with existing state', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: '' },
          candidates: [],
          rejectedCandidates: [],
          awaitingSelection: false,
        },
      ],
    ]);

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      searchLinkedInProfiles: async () => [makeCandidate()],
    });

    await handler(makeMessage('Show me other options'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Multiple matches found for "Jane Doe"/);
    assert.equal(peerState.get('+14155550100')?.awaitingSelection, true);
  });

  it('merges refinement when same person is mentioned again with company or keywords', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: 'initial' },
          candidates: [],
          rejectedCandidates: ['Old Jane'],
          awaitingSelection: false,
        },
      ],
    ]);

    let searchedPerson: ExtractedPerson | undefined;
    let searchedRejected: string[] | undefined;

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      extractPersonFromMessage: async () => ({
        firstName: 'jane',
        lastName: 'doe',
        company: 'OpenAI',
        conversationContext: 'Jane Doe at OpenAI',
      }),
      searchLinkedInProfiles: async (p, rejected) => {
        searchedPerson = p;
        searchedRejected = rejected;
        return [makeCandidate({ company: 'OpenAI' })];
      },
      generateDossier: async () => makeDossier({ currentCompany: 'OpenAI' }),
    });

    await handler(makeMessage('jane doe at OpenAI'));
    assert.equal(searchedPerson?.company, 'OpenAI');
    assert.deepEqual(searchedRejected, ['Old Jane']);
    assert.match(mockAgent.sent[0].text, /\*Jane Doe\*/);
  });

  it('resets rejectedCandidates when searching for a different person', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Jane', lastName: 'Doe', conversationContext: 'initial' },
          candidates: [],
          rejectedCandidates: ['Old Jane'],
          awaitingSelection: false,
        },
      ],
    ]);

    let searchedRejected: string[] | undefined;
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      extractPersonFromMessage: async () => ({
        firstName: 'Bob',
        lastName: 'Smith',
        conversationContext: 'Bob Smith',
      }),
      searchLinkedInProfiles: async (_p, rejected) => {
        searchedRejected = rejected;
        return [];
      },
    });

    await handler(makeMessage('Bob Smith'));
    assert.deepEqual(searchedRejected, []);
  });

  it('catches unexpected errors and sends fallback help message', async () => {
    const mockAgent = createMockAgent();
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
      extractPersonFromMessage: async () => {
        throw new Error('LLM unavailable');
      },
    });

    await handler(makeMessage('Jane Doe'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Send me a person’s name/);
  });

  it('catches errors during numeric selection and sends fallback help message', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Adam', lastName: 'Chan', conversationContext: 'Adam Chan' },
          candidates: [makeCandidate({ name: 'Adam Chan' })],
          rejectedCandidates: [],
          awaitingSelection: true,
        },
      ],
    ]);

    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      generateDossier: async () => {
        throw new Error('Dossier generation failed');
      },
    });

    await handler(makeMessage('1'));
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Send me a person’s name/);
  });

  it('returns profile options after wrong-person feedback followed by location refinement when state exists', async () => {
    const mockAgent = createMockAgent();
    const cache = createMockCache();
    const peerState = new Map<string, PeerState>();

    const wrongCandidate = makeCandidate({
      name: 'Jane Doe',
      headline: 'Marketing Manager',
      location: 'Austin, TX',
      linkedinUrl: 'https://www.linkedin.com/in/janedoe-austin',
    });
    const bayAreaCandidates = [
      makeCandidate({
        name: 'Adam Chan',
        headline: 'Staff Engineer at Stripe',
        location: 'San Francisco, CA',
        linkedinUrl: 'https://www.linkedin.com/in/adamchan-sf',
      }),
      makeCandidate({
        name: 'Adam Chan',
        headline: 'Product Lead at Figma',
        location: 'San Francisco Bay Area',
        linkedinUrl: 'https://www.linkedin.com/in/adamchan-bayarea',
      }),
      makeCandidate({
        name: 'Adam Chan',
        headline: 'Founder at Stealth AI',
        location: 'Palo Alto, CA',
        linkedinUrl: 'https://www.linkedin.com/in/adamchan-pa',
      }),
    ];

    let searchCount = 0;
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache,
      peerState,
      extractPersonFromMessage: async (text) => {
        if (text === 'Jane Doe') {
          return { firstName: 'Jane', lastName: 'Doe', conversationContext: 'Jane Doe' };
        }
        if (text.includes('San Francisco Bay Area')) {
          return {
            firstName: '',
            lastName: '',
            keywords: 'San Francisco Bay Area',
            conversationContext: text,
          };
        }
        return { firstName: '', lastName: '', conversationContext: text };
      },
      searchLinkedInProfiles: async (_person, rejected) => {
        searchCount += 1;
        if (searchCount === 1) return [wrongCandidate];
        assert.ok(rejected.some((r) => r.includes('janedoe-austin')));
        return bayAreaCandidates;
      },
      generateDossier: async (cand) =>
        makeDossier({
          matchedName: cand.name,
          headline: cand.headline,
          linkedinUrl: cand.linkedinUrl,
        }),
    });

    await handler(makeMessage('Jane Doe'));
    assert.match(mockAgent.sent[0].text, /\*Jane Doe\*/);

    await handler(makeMessage('This is the wrong person'));
    assert.match(mockAgent.sent[1].text, /reply with any extra details for Jane Doe/);

    await handler(makeMessage('He is in the San Francisco Bay Area'));
    assert.equal(mockAgent.sent.length, 3);
    assert.match(mockAgent.sent[2].text, /Multiple matches found for "Jane Doe"/);
    assert.match(mockAgent.sent[2].text, /1\. Adam Chan — Staff Engineer at Stripe \(San Francisco, CA\)/);
    assert.match(mockAgent.sent[2].text, /2\. Adam Chan — Product Lead at Figma \(San Francisco Bay Area\)/);
    assert.match(mockAgent.sent[2].text, /3\. Adam Chan — Founder at Stealth AI \(Palo Alto, CA\)/);
    assert.equal(peerState.get('+14155550100')?.awaitingSelection, true);
  });

  it('falls back to onboarding prompt on wrong-person + refinement when peerState is missing', async () => {
    const mockAgent = createMockAgent();
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState: new Map(),
      extractPersonFromMessage: async (text) => ({
        firstName: '',
        lastName: '',
        keywords: text.includes('San Francisco') ? 'San Francisco Bay Area' : undefined,
        conversationContext: text,
      }),
    });

    await handler(makeMessage('This is the wrong person'));
    assert.match(mockAgent.sent[0].text, /LinkedIn profile link.*more information/i);

    await handler(makeMessage('Let me give you more info on them'));
    assert.match(mockAgent.sent[1].text, /Send me a person’s name/);

    await handler(makeMessage('They are based in the San Francisco Bay Area'));
    assert.match(mockAgent.sent[2].text, /Send me a person’s name/);
  });

  it('does not reuse previous target when new message has no extracted name or refinement', async () => {
    const mockAgent = createMockAgent();
    const peerState = new Map<string, PeerState>([
      [
        '+14155550100',
        {
          person: { firstName: 'Adam', lastName: 'Chan', conversationContext: 'Adam Chan' },
          candidates: [makeCandidate({ name: 'Adam Chan' })],
          rejectedCandidates: [],
          awaitingSelection: false,
          lastDossier: makeDossier({ matchedName: 'Adam Chan' }),
        },
      ],
    ]);

    let searchCalled = false;
    const handler = createMessageHandler({
      getAgent: () => mockAgent.agent,
      cache: createMockCache(),
      peerState,
      extractPersonFromMessage: async (text) => ({
        firstName: '',
        lastName: '',
        conversationContext: text,
      }),
      searchLinkedInProfiles: async () => {
        searchCalled = true;
        return [makeCandidate({ name: 'Adam Chan' })];
      },
    });

    await handler(makeMessage('Is there something snaking fatty can do for me?'));
    assert.equal(searchCalled, false);
    assert.equal(mockAgent.sent.length, 1);
    assert.match(mockAgent.sent[0].text, /Send me a person’s name/);
  });
});

describe('createWebhookServer', () => {
  function invokeServer(
    server: http.Server,
    method: string,
    url: string,
    body = '',
    headers: Record<string, string | string[] | undefined> = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve) => {
      const req = new PassThrough() as unknown as http.IncomingMessage;
      req.method = method;
      req.url = url;
      req.headers = headers;

      let status = 200;
      const chunks: Buffer[] = [];
      const res = {
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: string | Buffer) {
          if (chunk !== undefined) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          }
          resolve({ status, body: Buffer.concat(chunks).toString('utf8') });
          return this;
        },
      } as unknown as http.ServerResponse;

      server.emit('request', req, res);
      if (body) {
        req.end(Buffer.from(body));
      } else {
        req.end();
      }
    });
  }

  it('returns 200 OK on valid POST /webhook and forwards rawBody and string headers', async () => {
    const mockAgent = createMockAgent();
    const server = createWebhookServer(mockAgent.agent);
    const payload = JSON.stringify({ event: 'message.received' });

    const res = await invokeServer(server, 'POST', '/webhook', payload, {
      'content-type': 'application/json',
      'x-linq-signature': 'sig-123',
      'x-multi': ['a', 'b'],
    });

    assert.equal(res.status, 200);
    assert.equal(res.body, 'OK');
    assert.equal(mockAgent.webhookCalls.length, 1);
    assert.equal(mockAgent.webhookCalls[0].rawBody, payload);
    assert.deepEqual(mockAgent.webhookCalls[0].headers, {
      'content-type': 'application/json',
      'x-linq-signature': 'sig-123',
    });
  });

  it('returns 400 when handleWebhook rejects', async () => {
    const mockAgent = createMockAgent();
    mockAgent.setWebhookError(new Error('Invalid signature'));
    const server = createWebhookServer(mockAgent.agent);

    const res = await invokeServer(server, 'POST', '/webhook', '{}');
    assert.equal(res.status, 400);
    assert.equal(res.body, 'invalid signature or payload');
  });

  it('returns 404 Not found for non-webhook routes or non-POST methods', async () => {
    const mockAgent = createMockAgent();
    const server = createWebhookServer(mockAgent.agent);

    const getRes = await invokeServer(server, 'GET', '/webhook');
    assert.equal(getRes.status, 404);
    assert.equal(getRes.body, 'Not found');

    const otherRes = await invokeServer(server, 'POST', '/other', '{}');
    assert.equal(otherRes.status, 404);
    assert.equal(otherRes.body, 'Not found');
  });

  it('returns 200 OK on GET /healthz', async () => {
    const mockAgent = createMockAgent();
    const server = createWebhookServer(mockAgent.agent);

    const res = await invokeServer(server, 'GET', '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.body, JSON.stringify({ status: 'ok' }));
  });
});

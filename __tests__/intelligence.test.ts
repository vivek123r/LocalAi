import { classifyRequest, isExplicitWebSearchRequest } from '../src/agent/router';
import { resolveOverlayProtectionAlpha } from '../src/components/FolioSurface';
import { isCancellationReply } from '../src/services/chatCommands';
import { solveHomework } from '../src/services/homework';
import {
  clearWebSearchCache,
  decomposeQuery,
  detectSensitiveQuery,
  formatWebEvidencePrompt,
  getWebSearchCacheSize,
  isSafePublicHttpsUrl,
  runWebSearch,
} from '../src/services/webSearch';

describe('Verdant Intelligence router, homework solver & SearchService v2', () => {
  beforeEach(() => {
    clearWebSearchCache();
  });

  it('routes requests deterministically without unnecessary model calls', () => {
    expect(classifyRequest('2x + 5 = 15', {
      hasDoc: false, hasPhoto: false, persona: 'study', webSearchEnabled: true, webSearchMode: 'quick',
    }).route).toBe('homework');

    expect(classifyRequest('Schedule dinner at 10 PM', {
      hasDoc: false, hasPhoto: false, persona: 'general', webSearchEnabled: true, webSearchMode: 'deep',
    }).route).toBe('command');

    expect(classifyRequest('Weather in Tokyo', {
      hasDoc: false, hasPhoto: false, persona: 'general', webSearchEnabled: true, webSearchMode: 'quick',
    }).route).toBe('weather');

    expect(classifyRequest('Compare React Native vs Flutter', {
      hasDoc: false, hasPhoto: false, persona: 'general', webSearchEnabled: true, webSearchMode: 'quick',
    }).route).toBe('web_deep');

    expect(classifyRequest('Who was Marie Curie?', {
      hasDoc: false, hasPhoto: false, persona: 'general', webSearchEnabled: false, webSearchMode: 'deep',
    }).route).toBe('chat');
  });

  it('solves algebra, quadratic, statistics, trig, chemistry, and physics deterministically', () => {
    const lin = solveHomework('2x + 5 = 15');
    expect(lin?.verifiedAnswer).toBe('x = 5');

    const quad = solveHomework('x^2 - 5x + 6 = 0');
    expect(quad?.verifiedAnswer).toBe('x = 3 or x = 2');

    const stats = solveHomework('stats: 2, 4, 6, 8');
    expect(stats?.verifiedAnswer).toContain('Mean = 5');
    expect(stats?.table?.rows.length).toBeGreaterThanOrEqual(4);

    const trig = solveHomework('sin(30 deg)');
    expect(trig?.verifiedAnswer).toBe('0.5');

    const ph = solveHomework('pH of 0.001 M');
    expect(ph?.verifiedAnswer).toBe('pH = 3');

    const ke = solveHomework('kinetic energy m=2 v=5');
    expect(ke?.verifiedAnswer).toBe('KE = 25 J');
  });

  it('validates HTTPS URLs strictly and detects sensitive query tokens', () => {
    expect(isSafePublicHttpsUrl('https://en.wikipedia.org/wiki/Alan_Turing')).toBe(true);
    expect(isSafePublicHttpsUrl('http://en.wikipedia.org/wiki/Alan_Turing')).toBe(false);
    expect(isSafePublicHttpsUrl('https://localhost/secret')).toBe(false);
    expect(isSafePublicHttpsUrl('https://127.0.0.1:8080/api')).toBe(false);
    expect(isSafePublicHttpsUrl('https://192.168.1.1/admin')).toBe(false);
    expect(isSafePublicHttpsUrl('https://10.0.0.5/internal')).toBe(false);
    expect(isSafePublicHttpsUrl('file:///etc/passwd')).toBe(false);

    expect(detectSensitiveQuery('Check alice@example.com at C:\\Users\\alice\\notes.txt')).toEqual([
      'email address',
      'local file path',
    ]);
  });

  it('supports Open-Meteo weather, Brave API, Deep Research conflict detection, cancellation, and TTL expiration', async () => {
    const mockFetch = jest.fn(async (url: string) => {
      if (url.includes('geocoding-api.open-meteo.com')) {
        return { ok: true, text: async () => JSON.stringify({ results: [{ name: 'Tokyo', country: 'Japan', latitude: 35.68, longitude: 139.69 }] }) };
      }
      if (url.includes('api.open-meteo.com')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            current: { time: '2026-12-04T12:00', temperature_2m: 14.2, relative_humidity_2m: 55, wind_speed_10m: 9.1 },
            daily: { temperature_2m_max: [16], temperature_2m_min: [8], precipitation_probability_max: [10] },
          }),
        };
      }
      if (url.includes('api.search.brave.com/res/v1/llm/context')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            grounding: { generic: [{ title: 'Brave Context Result', url: 'https://example.com/a', snippets: ['Published 2024 overview.'] }] },
          }),
        };
      }
      if (url.includes('en.wikipedia.org')) {
        return {
          ok: true,
          text: async () => JSON.stringify({ query: { search: [{ title: 'Source A', snippet: 'Released in 2022.', timestamp: '2026-01-01T00:00:00Z' }] } }),
        };
      }
      return {
        ok: true,
        text: async () => JSON.stringify({ search: [{ id: 'Q1', label: 'Source B', description: 'Updated in 2025.' }] }),
      };
    });

    const t0 = Date.parse('2026-12-04T12:00:00Z');
    const wx = await runWebSearch('Weather in Tokyo', {
      enabled: true, mode: 'quick', fetchImpl: mockFetch as unknown as typeof fetch, now: t0,
    });
    expect(wx.results[0].source).toBe('open_meteo');
    expect(wx.results[0].snippet).toContain('14.2°C');

    // Cache hit before TTL, expired after 20 minutes (> 15 min live TTL)
    const wxCached = await runWebSearch('Weather in Tokyo', {
      enabled: true, mode: 'quick', fetchImpl: mockFetch as unknown as typeof fetch, now: t0 + 5 * 60_000,
    });
    expect(wxCached.fromCache).toBe(true);
    expect(getWebSearchCacheSize(t0 + 20 * 60_000)).toBe(0);

    // Deep research decomposition + conflict detection
    expect(decomposeQuery('Qwen3.5 vs LFM3', 'deep').length).toBeGreaterThanOrEqual(2);
    const deep = await runWebSearch('Qwen3.5 vs LFM3', {
      enabled: true, mode: 'deep', fetchImpl: mockFetch as unknown as typeof fetch, now: t0,
    });
    expect(deep.conflictNote).toContain('different years');

    // Brave Context API when key is configured
    const brave = await runWebSearch('Verdant', {
      enabled: true, mode: 'quick', braveApiKey: 'test-key', useBraveContext: true, fetchImpl: mockFetch as unknown as typeof fetch, now: t0,
    });
    expect(brave.results[0].source).toBe('brave_context');

    // Cancellation
    const ac = new AbortController();
    ac.abort();
    await expect(runWebSearch('Aborted query', {
      enabled: true, signal: ac.signal, fetchImpl: mockFetch as unknown as typeof fetch, now: t0,
    })).rejects.toThrow('cancelled');
  });

  it('guarantees readable overlay backing alpha in Light & Dark modes when native glass falls back', () => {
    expect(resolveOverlayProtectionAlpha('glass', true, 'overlay')).toBeGreaterThanOrEqual(0.6);
    expect(resolveOverlayProtectionAlpha('glass', false, 'overlay')).toBeGreaterThanOrEqual(0.7);
    expect(resolveOverlayProtectionAlpha('frosted', true, 'overlay')).toBeGreaterThanOrEqual(0.84);
    expect(resolveOverlayProtectionAlpha('frosted', false, 'overlay')).toBeGreaterThanOrEqual(0.84);
    expect(resolveOverlayProtectionAlpha('glass', true, 'subtle')).toBe(0);
  });

  it('routes explicit & follow-up natural-language search requests without enabling persistent search', async () => {
    expect(isExplicitWebSearchRequest('Search the web for Jensen Huang')).toBe(true);
    expect(isExplicitWebSearchRequest('No, use web search')).toBe(true);
    expect(isExplicitWebSearchRequest('Verify that information')).toBe(true);

    const direct = classifyRequest('Search the web for Jensen Huang', {
      hasDoc: false, hasPhoto: false, persona: 'general', webSearchEnabled: false, webSearchMode: 'quick',
    });
    expect(direct.route).toBe('web_quick');
    if (direct.route === 'web_quick') {
      expect(direct.searchQuery).toBe('Jensen Huang');
      expect(direct.ephemeralSearch).toBe(true);
    }

    const followUp = classifyRequest('No, use web search', {
      hasDoc: false,
      hasPhoto: false,
      persona: 'general',
      webSearchEnabled: false,
      webSearchMode: 'quick',
      previousUserQuestion: 'Who is Jensen Huang?',
    });
    expect(followUp.route).toBe('web_quick');
    if (followUp.route === 'web_quick') {
      expect(followUp.searchQuery).toBe('Who is Jensen Huang?');
      expect(followUp.ephemeralSearch).toBe(true);
      expect(followUp.isCorrection).toBe(true);
    }

    expect(isCancellationReply('Cancel')).toBe(true);

    const wikiFetch = jest.fn(async (url: string) => {
      if (url.includes('en.wikipedia.org/w/api.php')) {
        return { ok: true, text: async () => JSON.stringify({ query: { search: [{ title: 'Jensen Huang', snippet: 'CEO of Nvidia', timestamp: '2026-12-01T00:00:00Z' }] } }) };
      }
      if (url.includes('en.wikipedia.org/api/rest_v1/page/summary')) {
        return { ok: true, text: async () => JSON.stringify({ extract: 'Jensen Huang is the co-founder, president, and CEO of Nvidia.', timestamp: '2026-12-01T00:00:00Z' }) };
      }
      return { ok: true, text: async () => JSON.stringify({}) };
    });

    const res = await runWebSearch('Who is Jensen Huang?', { enabled: true, mode: 'quick', fetchImpl: wikiFetch as unknown as typeof fetch });
    expect(res.results[0].snippet).toContain('CEO of Nvidia');
    const correctionPrompt = formatWebEvidencePrompt('Who is Jensen Huang?', res, true);
    expect(correctionPrompt).toContain('The user challenged the earlier answer');
    expect(correctionPrompt).toContain('CEO of Nvidia');
  });
});

import { routeIntent } from './intent';
import type { PersonaMode } from './personas';
import { solveHomework, type StudySolution } from '../services/homework';
import type { WebSearchMode } from '../services/webSearch';

type RoutedCommand = Extract<ReturnType<typeof routeIntent>, { kind: 'command' }>['request'];

export type RequestRoute =
  | { route: 'vision' }
  | { route: 'documents'; question: string; weather: boolean }
  | { route: 'command'; command: RoutedCommand }
  | { route: 'homework'; solution: StudySolution }
  | { route: 'weather'; mode: WebSearchMode; searchQuery: string; ephemeralSearch: boolean; isCorrection: boolean }
  | { route: 'web_quick'; searchQuery: string; ephemeralSearch: boolean; isCorrection: boolean }
  | { route: 'web_deep'; searchQuery: string; ephemeralSearch: boolean; isCorrection: boolean }
  | { route: 'chat' };

const FOLLOWUP_SEARCH_RE = /^(?:no[,.]?\s*)?(?:please\s+)?(?:use\s+web\s+search|search\s+the\s+web|search\s+online|look\s+(?:this|that|it)\s+up(?:\s+online)?|search\s+again|verify\s+(?:that|this)(?:\s+information)?|check\s+(?:this|that|it)?\s*online|check\s+the\s+web)[.!?\s]*$/i;
const EXPLICIT_SEARCH_PREFIX_RE = /^(?:please\s+)?(?:search\s+(?:the\s+web|online)\s+(?:for\s+)?|look\s+up\s+(.+?)\s+online|verify\s+(.+?)\s+online|use\s+web\s+search\s+(?:for|to\s+check)\s+)(.+)?$/i;

export function isExplicitWebSearchRequest(text: string): boolean {
  const clean = text.trim();
  return FOLLOWUP_SEARCH_RE.test(clean) || EXPLICIT_SEARCH_PREFIX_RE.test(clean);
}

export function resolveExplicitSearch(
  text: string,
  previousUserQuestion?: string,
): { query: string; isCorrection: boolean; needsTopic: boolean } | undefined {
  const clean = text.trim();
  if (FOLLOWUP_SEARCH_RE.test(clean)) {
    const prev = previousUserQuestion?.trim();
    if (!prev) return { query: '', isCorrection: true, needsTopic: true };
    return { query: prev, isCorrection: true, needsTopic: false };
  }
  const m = EXPLICIT_SEARCH_PREFIX_RE.exec(clean);
  if (!m) return undefined;
  const extracted = (m[1] || m[2] || m[3] || '').replace(/\s+online$/i, '').trim();
  if (!extracted && previousUserQuestion?.trim()) {
    return { query: previousUserQuestion.trim(), isCorrection: true, needsTopic: false };
  }
  return { query: extracted || clean, isCorrection: /^no[,.]?\s*/i.test(clean), needsTopic: !extracted };
}

export function classifyRequest(
  text: string,
  ctx: {
    hasDoc: boolean;
    hasPhoto: boolean;
    persona: PersonaMode;
    webSearchEnabled: boolean;
    webSearchMode: WebSearchMode;
    previousUserQuestion?: string;
  },
): RequestRoute {
  if (ctx.hasPhoto) return { route: 'vision' };
  if (ctx.hasDoc) return { route: 'documents', question: text, weather: false };

  const explicit = resolveExplicitSearch(text, ctx.previousUserQuestion);
  if (explicit) {
    const q = explicit.query || text;
    if (/\b(?:weather|forecast|temperature|rain|humidity)\b/i.test(q)) {
      return { route: 'weather', mode: ctx.webSearchMode, searchQuery: q, ephemeralSearch: !ctx.webSearchEnabled, isCorrection: explicit.isCorrection };
    }
    const isDeep = ctx.webSearchMode === 'deep' || /\b(?:compare|versus|vs\.?|pros and cons|analyze|research)\b/i.test(q);
    return {
      route: isDeep ? 'web_deep' : 'web_quick',
      searchQuery: q,
      ephemeralSearch: !ctx.webSearchEnabled,
      isCorrection: explicit.isCorrection,
    };
  }

  const intent = routeIntent(text);
  if (intent.kind === 'command') return { route: 'command', command: intent.request };
  if (ctx.webSearchEnabled && /\b(?:weather|forecast|temperature|rain|humidity)\b/i.test(text)) {
    return { route: 'weather', mode: ctx.webSearchMode, searchQuery: text, ephemeralSearch: false, isCorrection: false };
  }
  if (intent.kind === 'documents') return { route: 'documents', question: intent.question, weather: intent.weather };

  const solution = solveHomework(text);
  if (solution) return { route: 'homework', solution };

  if (ctx.webSearchEnabled) {
    if (ctx.webSearchMode === 'deep' || /\b(?:compare|versus|vs\.?|pros and cons|analyze|research)\b/i.test(text)) {
      return { route: 'web_deep', searchQuery: text, ephemeralSearch: false, isCorrection: false };
    }
    return { route: 'web_quick', searchQuery: text, ephemeralSearch: false, isCorrection: false };
  }

  return { route: 'chat' };
}

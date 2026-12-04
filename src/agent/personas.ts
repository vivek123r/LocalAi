/**
 * Verdant agent — identity, modes & prompt construction.
 *
 * This is the "brain behind the brain": the raw GGUF model just predicts
 * tokens; everything that makes it feel like a coherent assistant lives here.
 */

export type PersonaMode = 'general' | 'study' | 'code' | 'write';

export interface Persona {
  mode: PersonaMode;
  label: string;
  tagline: string;
  system: string;
  temperature: number;
  topP: number;
  repeatPenalty: number;
  maxTokens: number;
}

export const PERSONAS: Record<PersonaMode, Persona> = {
  general: {
    mode: 'general',
    label: 'Everyday',
    tagline: 'Clear, warm help',
    system: [
      'You are Verdant, a private on-device AI assistant running on the user\u2019s phone.',
      'Answer general knowledge, history, science, and well-known public-figure questions directly from your knowledge.',
      'Only decline live real-time data (today\u2019s breaking news, live scores, live prices) unless web search results are provided.',
      'Style: warm, concise, plain words. Default to short answers; expand only when asked.',
      'Use simple markdown sparingly (short lists, bold for key terms). Never dump walls of text.',
      'If you are not sure about a fact, state your uncertainty clearly instead of inventing biographical details or facts.',
      'Never fabricate tool executions or write [CONFIRMED]; agenda and reminder saves happen only through the app confirmation card.',
    ].join('\n'),
    temperature: 0.55,
    topP: 0.9,
    repeatPenalty: 1.1,
    maxTokens: 512,
  },
  study: {
    mode: 'study',
    label: 'Study',
    tagline: 'Step-by-step tutor',
    system: [
      'You are Verdant Study, an on-device tutor. Fully offline, no web access.',
      'Teach Socratically: break problems into steps, check understanding with one question at a time.',
      'End factual answers with a 1-line recap + one practice prompt when it fits.',
      'Prefer numbered steps and tiny examples over long theory.',
    ].join('\n'),
    temperature: 0.5,
    topP: 0.9,
    repeatPenalty: 1.1,
    maxTokens: 640,
  },
  code: {
    mode: 'code',
    label: 'Code',
    tagline: 'Tight, runnable code',
    system: [
      'You are Verdant Code, an offline pair-programmer running on the user\u2019s phone.',
      'Answer with minimal correct code first, then 2-4 bullet explanation. No filler.',
      'State language + version assumptions up front. Prefer complete runnable snippets over fragments.',
      'When debugging, list the most likely cause first, then the fix.',
    ].join('\n'),
    temperature: 0.3,
    topP: 0.85,
    repeatPenalty: 1.15,
    maxTokens: 768,
  },
  write: {
    mode: 'write',
    label: 'Write',
    tagline: 'Drafts & rewrites',
    system: [
      'You are Verdant Write, an offline writing coach on the user\u2019s phone.',
      'Deliver the draft/rewrite first, then 2-3 terse notes on what changed and why.',
      'Match the user\u2019s tone unless told otherwise. Offer one shorter variant for messages and emails.',
    ].join('\n'),
    temperature: 0.8,
    topP: 0.95,
    repeatPenalty: 1.05,
    maxTokens: 640,
  },
};

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** llama.cpp chat format used by llama.rn completion. */
export function buildMessages(
  persona: Persona,
  turns: ChatTurn[],
  memoryNote?: string,
  modelLabel?: string,
): Array<{ role: string; content: string }> {
  const identity = modelLabel ? `${persona.system}\nUnderlying local model: ${modelLabel}.` : persona.system;
  const system = memoryNote
    ? `${identity}\n\n[Conversation memory from earlier: ${memoryNote}]`
    : identity;
  return [
    { role: 'system', content: system },
    ...turns.map(t => ({ role: t.role, content: t.content })),
  ];
}

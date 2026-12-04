import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { AgentOrchestrator, type StreamCallbacks, type ToolCard } from '../agent/orchestrator';
import { createDebugEngine, longDaybookChat, seedDaybook } from '../agent/debugFixture';
import { routeIntent } from '../agent/intent';
import { classifyRequest } from '../agent/router';
import { buildMessages, PERSONAS, type PersonaMode } from '../agent/personas';
import { ALL_KNOWN_MODELS, getModelById, hasSharedProjector } from '../models';
import { deleteModel, modelExists } from '../services/downloader';
import { llamaEngine } from '../services/llama';
import { newId } from '../services/chatStore';
import { savePersona, saveSection, type AgendaServices, type SessionAccess } from '../services/storage';
import { displayAgenda, fieldsFor, normalizeAgenda, type AgendaFields, type AgendaItem } from '../services/agenda';
import { isAffirmativeReply, isCancellationReply, proposeAgendaFields } from '../services/chatCommands';
import type { CommandOrigin } from '../services/commands';
import { answerDocuments, type DocumentLibrary } from '../services/documents';
import { clearWebSearchCache, detectSensitiveQuery, formatWebEvidencePrompt, runWebSearch, type WebSearchMode } from '../services/webSearch';
import { hasOfflineVoice, shouldUseOcrForImage, speakText, stopSpeaking } from '../services/voice';
import { radius, useAppearance, useThemedStyles, type Palette, type WaveOrigin } from '../theme';
import { ChatHeader } from '../components/ChatHeader';
import { ChatInput, type ComposerAttachmentPreview } from '../components/ChatInput';
import { ChatTranscript } from '../components/ChatTranscript';
import { FolioSurface } from '../components/FolioSurface';
import { ModelCatalogPicker, ModelSheet } from '../components/ModelSheet';
import { PersonaChips } from '../components/PersonaChips';
import { SessionSheet } from '../components/SessionSheet';
import { AgendaSheet, type ChatAgendaRequest } from '../components/AgendaSheet';
import { DocumentSheet } from '../components/DocumentSheet';
import { AppearanceSheet } from '../components/AppearanceSheet';
import { MemorySheet } from '../components/MemorySheet';
import { PendingAgendaCard, ToolCardView } from '../components/ToolCard';
import { useVisionAttachment } from '../components/useVisionAttachment';
import { useVoiceCapture } from '../components/useVoiceCapture';
import { mediaModule, removeVisionPhoto } from '../services/nativeDocuments';
import type { MemoryStore } from '../services/memoryStore';
import { DaybookAction, DaybookTabs, TodayPage, type DaybookSection } from '../components/Daybook';
import { AtmosphericBackground } from '../components/AtmosphericBackground';
import { SidebarDrawer } from '../components/SidebarDrawer';

interface Props {
  modelId: string;
  modelPath: string;
  fixture?: boolean;
  initialSection?: DaybookSection;
  orchestrator: AgentOrchestrator;
  sessions: SessionAccess;
  agenda: AgendaServices;
  documents: DocumentLibrary;
  memory: MemoryStore;
  crossChat: boolean;
  onRecallChange: (enabled: boolean) => void;
  downloadStatus?: string;
  downloadFraction?: number;
  downloadDetails?: ReactNode;
  onSelectModel: (id: string) => Promise<'selected' | 'download' | undefined>;
  onDeleteModel: () => void;
}

export function ChatScreen({ modelId, modelPath, fixture, initialSection = 'Today', orchestrator, sessions, agenda, documents, memory, crossChat, onRecallChange,
  downloadStatus, downloadFraction, downloadDetails, onSelectModel, onDeleteModel }: Props) {
  const { styles } = useThemedStyles(makeStyles);
  const { preference, apply } = useAppearance();
  const [persona, setPersona] = useState<PersonaMode>(() => orchestrator.getMode());
  const [engineReady, setEngineReady] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [memoryPaused, setMemoryPaused] = useState(false);
  const [contextLimit, setContextLimit] = useState<number>();
  const [memorySize, setMemorySize] = useState<number>();
  const context = Math.min(getModelById(modelId).context, contextLimit ?? Infinity,
    !memorySize || memorySize < 4096 || (modelId === 'qwen35-2b' && memorySize < 6144) ? 2048 : Infinity);
  const [lastTps, setLastTps] = useState<number | null>(null);
  const [section, setSection] = useState<DaybookSection>(initialSection);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [suggestion, setSuggestion] = useState<{ text: string }>();
  const [settings, setSettings] = useState<'main' | 'models' | 'download' | 'appearance'>();
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [agendaOpen, setAgendaOpen] = useState(false);
  const [agendaRequest, setAgendaRequest] = useState<ChatAgendaRequest>();
  const [editingEvent, setEditingEvent] = useState<AgendaItem>();
  const [docsOpen, setDocsOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [citation, setCitation] = useState<string>();
  const openCitation = useCallback((id: string) => { Keyboard.dismiss(); setCitation(id); setDocsOpen(true); }, []);
  const [activeSession, setActiveSession] = useState(() => orchestrator.sessionId);
  const [workspace, setWorkspace] = useState(() => orchestrator.sessionId ? sessions.workspaceFor(orchestrator.sessionId) : sessions.currentWorkspace());
  const [temporary, setTemporary] = useState(() => !orchestrator.sessionId);
  const [temporaryKey, setTemporaryKey] = useState(0);
  const chatKey = temporary ? `temporary-${temporaryKey}` : (activeSession ?? 'default');
  const currentChat = useRef(chatKey);
  currentChat.current = chatKey;
  const projector = !fixture ? getModelById(modelId).projector : undefined;
  const vision = useVisionAttachment(projector, chatKey);
  const [documentAttachment, setAttachedDoc] = useState<{ id: string; title: string; chatKey: string }>();
  const attachedDoc = documentAttachment?.chatKey === chatKey ? documentAttachment : undefined;
  const documentPicking = useRef(false);
  useEffect(() => attachedDoc ? documents.retainForMessage(attachedDoc.id) : undefined, [attachedDoc, documents]);
  const [fixturePhoto, setFixturePhoto] = useState<string>();
  const [installedModelIds, setInstalledModelIds] = useState<Set<string>>(() => new Set());
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const speaking = useRef<symbol | null>(null);
  const [speechAvailable, setSpeechAvailable] = useState(false);
  const voice = useVoiceCapture(chatKey, transcript => setDrafts(previous => ({
    ...previous, [chatKey]: [previous[chatKey]?.trim(), transcript].filter(Boolean).join(' '),
  })));
  // True for the whole generation (not just before the first token) so the
  // stop button stays visible until streaming actually finishes.
  const [busy, setBusy] = useState(false);
  const [pendingAgenda, setPendingAgenda] = useState<{
    operationId: string;
    fields: AgendaFields;
    origin: CommandOrigin;
    chatKey: string;
    error?: string;
  }>();
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const [webSearchMode, setWebSearchMode] = useState<WebSearchMode>('quick');
  const [webSearchStatus, setWebSearchStatus] = useState<string>();
  const [braveApiKey, setBraveApiKey] = useState('');
  const webSearchAbort = useRef<AbortController | null>(null);
  const activePending = pendingAgenda?.chatKey === chatKey ? pendingAgenda : undefined;
  const ios = Platform.OS === 'ios';
  const supportsKeyboardAvoidance = ios || Platform.OS === 'android';
  const { bottom } = useSafeAreaInsets();
  const [keyboardVisible, setKeyboardVisible] = useState(() => supportsKeyboardAvoidance && Keyboard.isVisible());
  const showSection = useCallback((next: DaybookSection) => {
    Keyboard.dismiss();
    setSection(next);
    saveSection(next, fixture).catch(() => {});
  }, [fixture]);
  const invalidateRecall = useCallback(() => orchestrator.invalidateRecall(), [orchestrator]);
  const openAgenda = useCallback((item?: AgendaItem) => {
    Keyboard.dismiss();
    setAgendaRequest(undefined);
    setEditingEvent(item);
    setAgendaOpen(true);
  }, []);
  const renderCard = useCallback((card: ToolCard) => (
    <ToolCardView card={card} commands={agenda.commands} onEditEvent={openAgenda} />
  ), [agenda.commands, openAgenda]);
  const remember = useCallback((messageId: string) => {
    const id = orchestrator.sessionId;
    if (!id) return;
    Alert.alert('Remember this message?', 'The message will appear in Memory.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remember', onPress: () => {
        try {
          Alert.alert(memory.remember(id, messageId) ? 'Saved to Memory' : 'Already in Memory');
        } catch {
          Alert.alert('Could not remember the message');
        }
      } },
    ]);
  }, [memory, orchestrator]);

  useEffect(() => orchestrator.subscribe((messages, streaming) => {
    if (streaming) return;
    setActiveSession(orchestrator.sessionId);
    const last = [...messages].reverse().find(m => m.role === 'assistant' && m.tokPerSec);
    setLastTps(last?.tokPerSec ?? null);
  }), [orchestrator]);

  useEffect(() => {
    let active = true;
    const inspect = async () => {
      let size = 0;
      if (!fixture) {
        try { size = await mediaModule().deviceMemoryMegabytes?.() ?? 0; }
        catch { /* The current build may not support the memory hint. */ }
      }
      if (active) setMemorySize(size);
    };
    inspect();
    return () => { active = false; };
  }, [fixture]);

  useEffect(() => {
    if (!supportsKeyboardAvoidance) return;
    const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setKeyboardVisible(false));
    return () => { show.remove(); hide.remove(); };
  }, [ios, supportsKeyboardAvoidance]);

  useEffect(() => {
    if (__DEV__ && fixture) {
      orchestrator.attachEngine(createDebugEngine());
      setEngineReady(true);
      return;
    }
    let active = true;
    setEngineReady(false);
    setEngineError(null);
    orchestrator.detachEngine();
    if (!modelPath || memoryPaused || memorySize === undefined) return;
    llamaEngine.load({ modelPath, nCtx: context }).then(() => {
      if (!active) return;
      orchestrator.attachEngine(llamaEngine, context);
      setEngineReady(true);
    }).catch(e => {
      if (active) setEngineError(String(e?.message ?? e));
    });
    return () => { active = false; };
  }, [context, fixture, modelPath, memoryPaused, memorySize, orchestrator]);

  useEffect(() => {
    if (!ios || fixture || !modelPath) return;
    const subscription = AppState.addEventListener('memoryWarning', () => {
      setMemoryPaused(true);
      setContextLimit(previous => Math.max(2048, Math.floor((previous ?? context) / 2)));
      setEngineReady(false);
      orchestrator.stop();
      llamaEngine.release().catch(() => {});
    });
    return () => subscription.remove();
  }, [context, fixture, ios, modelPath, orchestrator]);

  const confirmPendingAgenda = useCallback(async (pending: NonNullable<typeof activePending>) => {
    const normalized = normalizeAgenda(pending.fields);
    if (!normalized.draft) {
      const msg = normalized.message ?? 'Enter a valid title, date (YYYY-MM-DD), and time (HH:MM).';
      setPendingAgenda(prev => (prev?.operationId === pending.operationId ? { ...prev, error: msg } : prev));
      return { ok: false as const, message: msg };
    }
    const proposed = agenda.commands.propose(
      { command: 'agenda.create', operationId: pending.operationId, arguments: normalized.draft },
      pending.origin,
    );
    if (proposed.status !== 'needs confirmation') {
      const msg = proposed.status === 'error' ? proposed.message : 'Could not prepare this agenda entry.';
      setPendingAgenda(prev => (prev?.operationId === pending.operationId ? { ...prev, error: msg } : prev));
      return { ok: false as const, message: msg };
    }
    const confirmed = agenda.commands.confirm(
      { command: 'agenda.create', operationId: pending.operationId, revision: proposed.revision },
      pending.origin,
    );
    if (confirmed.status !== 'result') {
      const msg = confirmed.status === 'error' ? confirmed.message : 'Could not save this agenda entry.';
      setPendingAgenda(prev => (prev?.operationId === pending.operationId ? { ...prev, error: msg } : prev));
      return { ok: false as const, message: msg };
    }
    setPendingAgenda(undefined);
    let text = `Saved "${confirmed.value.title}" (${displayAgenda(confirmed.value)}) to Local Agenda.`;
    if (normalized.draft.reminderAt !== undefined) {
      try {
        const status = await agenda.reminders.reconcile();
        if (!status.allowed) {
          text += ' Native reminder could not be scheduled because notification permission is denied.';
        } else if (status.failed > 0) {
          text += ` Native reminder failed for ${status.failed} item(s).`;
        } else {
          text += ' Reminder scheduled.';
        }
      } catch {
        text += ' Native reminder could not be scheduled.';
      }
    }
    return { ok: true as const, id: confirmed.value.id, text };
  }, [agenda.commands, agenda.reminders]);

  const send = useCallback(
    async (text: string) => {
      const photoDraft = vision.input;
      const photoOcr = Boolean(photoDraft && shouldUseOcrForImage(text));
      const visualQuestion = Boolean(photoDraft && !photoOcr);
      const pendingMatch = activePending && !attachedDoc && !photoDraft;
      const affirmative = pendingMatch && isAffirmativeReply(text);
      const cancelling = pendingMatch && isCancellationReply(text);
      const intent = attachedDoc || photoDraft ? { kind: 'chat' } as const : routeIntent(text);
      const previousUserQuestion = [...orchestrator.snapshot()]
        .reverse()
        .find(m => m.role === 'user')?.text;
      const routed = classifyRequest(text, {
        hasDoc: !!attachedDoc,
        hasPhoto: !!photoDraft,
        persona,
        webSearchEnabled,
        webSearchMode,
        previousUserQuestion,
      });
      if (busy || orchestrator.isGenerating || voice.status) return false;
      if (visualQuestion && !projector) {
        Alert.alert('Vision model required', 'Choose a vision-capable model for this question, or ask to read the text in the photo.');
        return false;
      }
      if (
        !engineReady &&
        !affirmative &&
        !cancelling &&
        routed.route !== 'command' &&
        routed.route !== 'homework' &&
        routed.route !== 'documents' &&
        routed.route !== 'weather' &&
        routed.route !== 'web_quick' &&
        routed.route !== 'web_deep' &&
        !attachedDoc &&
        !photoOcr
      ) {
        Alert.alert('Model unavailable', modelPath ? 'The model must finish loading before you can ask this.'
          : 'Download a model for general chat. Local tools work without one.',
        modelPath ? undefined : [{ text: 'Cancel', style: 'cancel' }, { text: 'Choose model', onPress: () => setSettings('models') }]);
        return false;
      }
      let projectorPath: string | undefined;
      if (photoDraft && visualQuestion) {
        projectorPath = await vision.prepare(photoDraft);
        if (!projectorPath || !vision.owns(photoDraft) || orchestrator.isGenerating || currentChat.current !== chatKey) return false;
      }
      const command = intent.kind === 'command' ? intent.request : undefined;
      const sessionId = orchestrator.sessionId;
      let localReply: StreamCallbacks['localReply'];
      let releaseDocument: (() => void) | undefined;
      if (affirmative && activePending) {
        localReply = async () => {
          const outcome = await confirmPendingAgenda(activePending);
          return outcome.ok
            ? { text: outcome.text, card: { kind: 'agenda', id: outcome.id } }
            : outcome.message;
        };
      } else if (cancelling && activePending) {
        localReply = () => {
          setPendingAgenda(undefined);
          return 'Cancelled. Nothing was added to your agenda.';
        };
      } else if (photoDraft && photoOcr) {
        localReply = async (engine, cancelled) => {
          const stage = mediaModule().stageVisionPhoto;
          if (!stage) return 'Photo text extraction is unavailable in this build.';
          try {
            const id = await documents.importPhoto(await stage(photoDraft.imagePath, photoDraft.title));
            if (cancelled()) return '';
            releaseDocument = documents.retainForMessage(id);
            return answerDocuments(documents, text, false, engine, context, cancelled, Date.now(), id);
          } catch (error) {
            return error instanceof Error ? error.message : 'Could not extract text from this photo.';
          }
        };
      } else if (attachedDoc) {
        releaseDocument = documents.retainForMessage(attachedDoc.id);
        localReply = (engine, cancelled) => answerDocuments(documents, text, false, engine, context, cancelled, Date.now(), attachedDoc.id);
        setAttachedDoc(undefined);
      } else if (command?.command === 'theme.accent' || command?.command === 'theme.undo') {
        const origin = sessionId ? { kind: 'chat', sessionId } as const : { kind: 'manual' } as const;
        localReply = () => {
          const result = agenda.commands.execute(command, origin);
          if (result.status === 'result') {
            apply(result.value);
            return command.command === 'theme.undo' ? 'Restored the previous appearance.' : 'Appearance updated. Say “undo accent” to revert it.';
          }
          return result.status === 'needs confirmation' ? 'Open Appearance to change this setting.' : result.message;
        };
      } else if (intent.kind === 'documents') {
        localReply = (engine, cancelled) => answerDocuments(documents, intent.question, intent.weather, engine, context, cancelled);
        setAttachedDoc(undefined);
      } else if (command) {
        const origin = sessionId ? { kind: 'chat', sessionId } as const : { kind: 'manual' } as const;
        localReply = async (engine, cancelled, operationId) => {
          if (command.command === 'agenda.create') {
            const fields = command.fields ?? (engine ? await proposeAgendaFields(text, engine, command.reminder)
              : { ...fieldsFor(), date: '', title: '', reminder: command.reminder });
            if (!cancelled()) {
              setPendingAgenda({ operationId: newId(), fields, origin, chatKey });
            }
            return 'Review the confirmation card below and tap Confirm & Save (or reply "Yes") to add it to Local Agenda.';
          }
          if (command.command === 'checklist.show') {
            const result = agenda.commands.execute({ command: 'checklist.list' }, origin);
            if (result.status !== 'result') return 'Could not open your checklists.';
            const matches = result.value.filter(item => item.title.toLowerCase() === command.title.toLowerCase());
            if (matches.length !== 1) return matches.length ? 'Multiple checklists share that title. Choose one in Agenda.'
              : 'No checklist has that title. Open Agenda to see your checklists.';
            return { text: 'Checklist', card: { kind: 'checklist', id: matches[0].id } };
          }
          if (command.command === 'note.create' || command.command === 'checklist.create' || command.command === 'chart.create') {
            const result = agenda.commands.execute({ ...command, operationId }, origin);
            if (result.status !== 'result') {
              return result.status === 'needs confirmation' ? 'Review this action before saving.' : result.message;
            }
            if (command.command === 'note.create') return 'Note saved to Memory.';
            return { text: command.command === 'chart.create' ? 'Chart' : 'Checklist created.',
              card: { kind: command.command === 'chart.create' ? 'chart' : 'checklist', id: result.value } };
          }
          if (command.command === 'agenda.list') {
            const result = agenda.commands.execute(command, origin);
            if (result.status === 'result') {
              return result.value.length ? result.value.map(item => `• ${item.title} · ${displayAgenda(item)}`).join('\n')
                : command.range === 'today' ? 'Your agenda is clear today.' : 'You have no upcoming events.';
            }
            return result.status === 'needs confirmation' ? 'Open Agenda to review this request.' : result.message;
          }
          const result = agenda.commands.execute(command, origin);
          if (result.status !== 'result') {
            return result.status === 'needs confirmation' ? 'Enter a calculation.' : result.message;
          }
          return command.command === 'convert' ? `${result.value} ${command.to}` : String(result.value);
        };
      } else if (routed.route === 'homework') {
        const sol = routed.solution;
        localReply = () => ({
          text: `${sol.title}: **${sol.verifiedAnswer}**`,
          card: { kind: 'study', solution: sol },
        });
      } else if (routed.route === 'weather' || routed.route === 'web_quick' || routed.route === 'web_deep') {
        const searchQuery = routed.searchQuery;
        const sensitive = detectSensitiveQuery(searchQuery);
        if (sensitive.length > 0) {
          const proceed = await new Promise<boolean>(resolve => {
            Alert.alert(
              'Sensitive details detected',
              `Your prompt contains ${sensitive.join(', ')}. Verdant strips private details locally before sending a minimal public query. Continue?`,
              [
                { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
                { text: 'Search public query', onPress: () => resolve(true) },
              ],
            );
          });
          if (!proceed) return false;
        }
        const searchMode: WebSearchMode = routed.route === 'web_deep' ? 'deep' : 'quick';
        localReply = async (engine, cancelled) => {
          const controller = new AbortController();
          webSearchAbort.current = controller;
          try {
            setWebSearchStatus(searchMode === 'deep' ? 'Deep research: Searching…' : 'Searching…');
            const searchRes = await runWebSearch(searchQuery, {
              enabled: true,
              mode: searchMode,
              braveApiKey: braveApiKey || undefined,
              signal: controller.signal,
            });
            if (cancelled() || controller.signal.aborted) return '';
            setWebSearchStatus('Reading…');
            const prompt = formatWebEvidencePrompt(searchQuery, searchRes, routed.isCorrection);
            if (!engine) {
              return {
                text: searchRes.results.length
                  ? searchRes.results.map((r, i) => `[${i + 1}] ${r.title}: ${r.snippet}`).join('\n\n')
                  : 'No public web results matched that query.',
                citations: searchRes.citations,
              };
            }
            setWebSearchStatus('Answering…');
            const activePersona = PERSONAS[persona];
            const modelLabel = fixture ? 'MiniCPM 1B' : getModelById(modelId).shortLabel;
            const completion = await engine.completion({
              messages: buildMessages(activePersona, [{ role: 'user', content: prompt }], undefined, modelLabel),
              n_predict: activePersona.maxTokens,
              temperature: activePersona.temperature,
              top_p: activePersona.topP,
              repeat_penalty: activePersona.repeatPenalty,
              stop: ['<|im_end|>', '<|endoftext|>', 'User:', '\nUser:'],
            }, () => {});
            if (cancelled()) return '';
            return { text: completion.text, citations: searchRes.citations };
          } catch (err) {
            if (controller.signal.aborted || cancelled()) return 'Web search cancelled.';
            return err instanceof Error
              ? `${err.message} Disable web search to continue offline.`
              : 'Web search failed. Disable web search to continue offline.';
          } finally {
            setWebSearchStatus(undefined);
            webSearchAbort.current = null;
          }
        };
      }
      setBusy(true);
      const photo = photoDraft ? vision.take() : undefined;
      if (fixturePhoto) setFixturePhoto(undefined);
      orchestrator
        .send(text, {
          localReply,
          ...(photo && projectorPath ? {
            inputTokenReserve: 640,
            complete: (params, onText) => llamaEngine.completeVision(params, { imagePath: photo.imagePath, projectorPath }, onText),
          } : {}),
          onStats: (tokensPerSec, tokens, firstVisibleMs) => {
            if (__DEV__) console.info('Verdant inference', { firstVisibleMs, tokensPerSec, tokens });
          },
        })
        .catch(() => Alert.alert('Could not save the message', 'Try again after reopening Verdant.'))
        .finally(() => {
          releaseDocument?.();
          if (photo) removeVisionPhoto(photo.imagePath);
          setBusy(false);
        });
      return true;
    },
    [activePending, agenda, apply, attachedDoc, braveApiKey, confirmPendingAgenda, documents, engineReady, fixture, fixturePhoto, busy, context, modelId, modelPath, orchestrator, persona, vision,
      chatKey, projector, voice.status, webSearchEnabled, webSearchMode],
  );

  const stop = useCallback(() => {
    orchestrator.stop();
  }, [orchestrator]);

  const doClear = useCallback(() => {
    Alert.alert('Clear conversation?', 'This erases the on-device history.', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Clear',
        style: 'destructive',
        onPress: () => {
          try {
            orchestrator.clear();
            if (temporary) setTemporaryKey(key => key + 1);
          } catch {
            Alert.alert('Could not clear the conversation', 'Try again after reopening Verdant.');
          }
        },
      },
    ]);
  }, [orchestrator, temporary]);

  const pickPersona = useCallback(
    (m: PersonaMode) => {
      setPersona(m);
      orchestrator.setMode(m);
      savePersona(m, fixture).catch(() => Alert.alert('Could not save the persona', 'This choice applies until you close Verdant.'));
    },
    [fixture, orchestrator],
  );

  const selectSession = (id?: string) => {
    if (temporary || id !== activeSession) {
      if (orchestrator.isGenerating) return;
      try {
        const session = sessions.activate(id, workspace);
        setSuggestion(undefined);
        orchestrator.restore(session.messages, session.persistence, session.hasEarlier);
        setTemporary(false);
      } catch {
        Alert.alert('Could not open this chat');
        return;
      }
    }
    setSessionsOpen(false);
  };

  const chooseWorkspace = (next: string | null) => {
    if (orchestrator.isGenerating) return;
    try {
      const session = sessions.openWorkspace(next);
      setSuggestion(undefined);
      orchestrator.restore(session.messages, session.persistence, session.hasEarlier);
      setWorkspace(next);
      setTemporary(false);
      setSessionsOpen(false);
    } catch { Alert.alert('Could not open the workspace'); }
  };

  const createWorkspace = (name: string) => {
    if (orchestrator.isGenerating) return;
    const created = sessions.createWorkspace(name);
    setSuggestion(undefined);
    orchestrator.restore(created.session.messages, created.session.persistence, created.session.hasEarlier);
    setWorkspace(created.workspace);
    setTemporary(false);
    setSessionsOpen(false);
  };

  const startTemporary = () => {
    if (orchestrator.isGenerating) return;
    setSuggestion(undefined);
    orchestrator.restore([]);
    setTemporary(true);
    setTemporaryKey(key => key + 1);
    setSessionsOpen(false);
  };

  const deleteSavedSession = (id: string) => {
    try {
      if (id === activeSession) orchestrator.clear();
      else {
        sessions.delete(id);
        if (crossChat) orchestrator.invalidateRecall();
      }
    } catch {
      Alert.alert('Could not delete this chat');
    }
  };

  const refreshInstalledModels = useCallback(async () => {
    if (fixture) {
      setInstalledModelIds(new Set([modelId]));
      return;
    }
    const entries = await Promise.all(
      ALL_KNOWN_MODELS.map(async m => ((await modelExists(m).catch(() => ({ exists: false }))).exists ? m.id : null)),
    );
    setInstalledModelIds(new Set(entries.filter((id): id is string => Boolean(id))));
  }, [fixture, modelId]);

  useEffect(() => {
    if (settings === 'models') refreshInstalledModels().catch(() => {});
  }, [refreshInstalledModels, settings]);

  useEffect(() => {
    let active = true;
    const check = () => { hasOfflineVoice().then(available => { if (active) setSpeechAvailable(available); }); };
    check();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') check();
      if (state === 'background') stopSpeaking();
    });
    return () => { active = false; subscription.remove(); };
  }, []);

  useEffect(() => {
    setSpeakingId(null);
    return () => { speaking.current = null; stopSpeaking(); };
  }, [chatKey]);

  const deleteModelById = useCallback((id: string) => {
    const info = getModelById(id);
    const removeProjector = info.projector && !hasSharedProjector(info);
    Alert.alert(
      `Delete ${info.shortLabel}?`,
      `Removes ${info.sizeLabel}${removeProjector ? ' and its vision add-on' : ''} from local storage.`,
      [
        { text: 'Keep', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            if (id === modelId) {
              setSettings(undefined);
              onDeleteModel();
              return;
            }
            await deleteModel(info.fileName).catch(() => {});
            if (info.projector && removeProjector) await deleteModel(info.projector.fileName).catch(() => {});
            refreshInstalledModels().catch(() => {});
          },
        },
      ],
    );
  }, [modelId, onDeleteModel, refreshInstalledModels]);

  const handleImportComposerDoc = useCallback(async () => {
    if (fixture) {
      const existing = documents.list()[0];
      if (existing) {
        setAttachedDoc({ id: existing.id, title: existing.title, chatKey });
      } else {
        setDocsOpen(true);
      }
      return;
    }
    if (documentPicking.current) return;
    documentPicking.current = true;
    try {
      const importedId = await documents.pick();
      if (importedId && currentChat.current === chatKey) {
        const doc = documents.list().find(item => item.id === importedId);
        vision.remove();
        setAttachedDoc({ id: importedId, title: doc?.title ?? 'Document', chatKey });
        orchestrator.invalidateRecall();
      }
    } catch (err) {
      if (currentChat.current === chatKey) {
        Alert.alert('Document attachment', err instanceof Error ? err.message : 'Choose a UTF-8 TXT, Markdown, PDF, or image.');
      }
    } finally {
      documentPicking.current = false;
    }
  }, [chatKey, documents, fixture, orchestrator, vision]);

  const handleSpeakMessage = useCallback(async (msg: { id: string; text: string }) => {
    if (speakingId === msg.id) {
      speaking.current = null;
      stopSpeaking();
      setSpeakingId(null);
      return;
    }
    if (voice.status || !speechAvailable) return;
    const playback = Symbol();
    speaking.current = playback;
    setSpeakingId(msg.id);
    try {
      await speakText(msg.text);
    } catch {
      if (speaking.current === playback) Alert.alert('Speech playback', 'The offline voice could not read this reply.');
    } finally {
      if (speaking.current === playback) {
        speaking.current = null;
        setSpeakingId(null);
      }
    }
  }, [speakingId, speechAvailable, voice.status]);

  const selectPhoto = async (camera: boolean) => {
    if (documentPicking.current) return;
    if (await vision.select(camera)) setAttachedDoc(undefined);
  };

  const composerPreviews: ComposerAttachmentPreview[] = [];
  if (vision.input) {
    composerPreviews.push({
      id: 'photo-vision',
      kind: 'photo',
      label: vision.input.title,
      detail: !projector || shouldUseOcrForImage(drafts[chatKey] ?? '') ? 'Photo text extraction' : 'On-device vision',
      imagePath: vision.input.imagePath,
      onRemove: vision.remove,
    });
  } else if (fixturePhoto) {
    composerPreviews.push({
      id: 'photo-preview',
      kind: 'photo',
      label: fixturePhoto,
      detail: 'Preview photo',
      onRemove: () => setFixturePhoto(undefined),
    });
  }
  if (webSearchEnabled) {
    composerPreviews.push({
      id: 'web-search',
      kind: 'search',
      label: webSearchMode === 'deep' ? 'Deep research' : 'Quick search',
      detail: webSearchMode === 'deep' ? 'Multi-source · tap for Quick' : 'Fast lookup · tap for Deep',
      onPress: () => setWebSearchMode(m => (m === 'quick' ? 'deep' : 'quick')),
      onRemove: () => setWebSearchEnabled(false),
    });
  }
  if (attachedDoc) {
    composerPreviews.push({
      id: `doc-${attachedDoc.id}`,
      kind: 'doc',
      label: attachedDoc.title,
      detail: 'Bounded SQLite excerpts',
      onRemove: () => setAttachedDoc(undefined),
    });
  }

  const edgeSwipe = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_evt, gesture) =>
        gesture.dx > 14 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
      onPanResponderRelease: (_evt, gesture) => {
        if (gesture.dx > 36 || gesture.vx > 0.35) {
          Keyboard.dismiss();
          setSidebarOpen(true);
        }
      },
    }),
  ).current;

  const setAppearanceMode = useCallback((nextMode: 'dark' | 'light', origin?: WaveOrigin) => {
    const result = agenda.commands.execute({
      command: 'theme.set',
      value: { ...preference, mode: nextMode },
    }, { kind: 'manual' });
    if (result.status === 'result') apply(result.value, origin);
  }, [agenda.commands, apply, preference]);

  const resolveCitation = useCallback((id: string) => {
    const excerpt = documents.citation(id);
    return excerpt ? { title: excerpt.title, locator: excerpt.locator } : undefined;
  }, [documents]);

  const activeModelLabel = modelPath || fixture ? getModelById(modelId).shortLabel : 'No model';
  const docCount = documents.list().length;
  const memCount = memory.list().length;
  const todayAgendaCount = useMemo(() => {
    const list = agenda.commands.execute({ command: 'agenda.list', range: 'today' }, { kind: 'manual' });
    return list.status === 'result' ? list.value.length : 0;
  }, [agenda.commands]);

  return (
    <KeyboardAvoidingView style={styles.safe} behavior={supportsKeyboardAvoidance ? 'padding' : undefined}>
      <AtmosphericBackground />
      <SafeAreaView style={styles.flex} edges={['top', 'left', 'right']}>
        {section !== 'Chat' && !!downloadStatus && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Model download: ${downloadStatus}`}
            accessibilityHint="Open model download details"
            style={styles.downloadBannerWrap}
            onPress={() => { Keyboard.dismiss(); setSettings('download'); }}>
            <FolioSurface borderRadius={radius.pill} tone="card" style={styles.downloadStatus}>
              <Text style={styles.downloadStatusText} numberOfLines={1}>{downloadStatus}</Text>
              <View style={styles.downloadTrack}>
                <View
                  style={[
                    styles.downloadFill,
                    { width: `${Math.round(Math.max(0, Math.min(1, downloadFraction ?? 0)) * 100)}%` },
                  ]}
                />
              </View>
            </FolioSurface>
          </Pressable>
        )}
        {section === 'Today' && (
          <TodayPage
            commands={agenda.commands}
            documentCount={docCount}
            memoryCount={memCount}
            onMenu={() => { Keyboard.dismiss(); setSidebarOpen(true); }}
            onAgenda={() => openAgenda()}
            onEdit={openAgenda}
            onLibrary={() => showSection('Library')}
            onMemory={() => { Keyboard.dismiss(); setMemoryOpen(true); }}
            onPlan={prompt => { setSuggestion({ text: prompt }); showSection('Chat'); }}
          />
        )}
        {section === 'Library' && <DocumentSheet inline library={documents}
          onMenu={() => { Keyboard.dismiss(); setSidebarOpen(true); }}
          onClose={() => showSection('Chat')}
          onMemory={() => { Keyboard.dismiss(); setMemoryOpen(true); }}
          onSettings={() => { Keyboard.dismiss(); setSettings('main'); }}
          onRemove={() => {
            if (orchestrator.isGenerating) orchestrator.stop();
            orchestrator.invalidateRecall();
          }}
          onAsk={question => { showSection('Chat'); send(`Ask documents: ${question}`); }} />}

        <View style={[styles.flex, section !== 'Chat' && styles.hidden]}>
          <ChatHeader
            temporary={temporary}
            modelLabel={activeModelLabel}
            modeLabel={PERSONAS[persona].label}
            downloadStatus={downloadStatus}
            downloadFraction={downloadFraction}
            onMenu={() => { Keyboard.dismiss(); setSidebarOpen(true); }}
            onNewChat={() => { Keyboard.dismiss(); selectSession(); }}
            onModelPress={() => { Keyboard.dismiss(); setSettings('models'); }}
            onDownloadPress={() => { Keyboard.dismiss(); setSettings('download'); }}
            onSettings={() => { Keyboard.dismiss(); setSettings('main'); }}
          />
          {(engineError || memoryPaused) && (
          <View style={styles.errWrap}>
            <Text style={styles.errTitle}>{memoryPaused ? 'Model paused to free memory' : 'Could not load the model'}</Text>
            {!!engineError && <Text style={styles.errBody}>{engineError}</Text>}
            <Pressable accessibilityRole="button" style={styles.errBtn}
              onPress={memoryPaused ? () => setMemoryPaused(false) : () => setSettings('models')}>
              <Text style={styles.errBtnText}>{memoryPaused ? 'Reload model' : 'Open Models'}</Text>
            </Pressable>
          </View>
          )}
          <ChatTranscript key={`transcript-${chatKey}`} orchestrator={orchestrator} ready
            onCitation={openCitation} resolveCitation={resolveCitation}
            onRemember={temporary ? undefined : remember} renderCard={renderCard}
            onSpeak={speechAvailable ? handleSpeakMessage : undefined}
            speakingId={speakingId} />

          <View style={[styles.composerDock, !keyboardVisible && { paddingBottom: Math.max(0, bottom - 4) }]}>
            {activePending && (
              <PendingAgendaCard
                fields={activePending.fields}
                error={activePending.error}
                busy={busy}
                onChange={next => setPendingAgenda(prev => (prev?.operationId === activePending.operationId ? { ...prev, fields: next, error: undefined } : prev))}
                onConfirm={() => {
                  confirmPendingAgenda(activePending).then(res => {
                    if (res.ok) orchestrator.addLocalNote(res.text, { kind: 'agenda', id: res.id });
                  });
                }}
                onEditSheet={() => {
                  setAgendaRequest(
                    activePending.origin.kind === 'chat'
                      ? { origin: { kind: 'chat', sessionId: activePending.origin.sessionId }, fields: activePending.fields }
                      : undefined,
                  );
                  setEditingEvent(undefined);
                  setPendingAgenda(undefined);
                  setAgendaOpen(true);
                }}
                onCancel={() => {
                  setPendingAgenda(undefined);
                  orchestrator.addLocalNote('Cancelled. Nothing was added to your agenda.');
                }}
              />
            )}
            <ChatInput
              key={chatKey}
              ready
              generating={busy}
              draft={drafts[chatKey] ?? ''}
              onDraftChange={text => setDrafts(prev => ({ ...prev, [chatKey]: text }))}
              onSend={send}
              onStop={() => {
                webSearchAbort.current?.abort();
                stop();
              }}
              suggestion={suggestion}
              previews={composerPreviews}
              webSearchEnabled={webSearchEnabled}
              onToggleWebSearch={() => setWebSearchEnabled(prev => !prev)}
              webSearchStatus={webSearchStatus}
              onCancelWebSearch={() => webSearchAbort.current?.abort()}
              onOpenCamera={fixture
                ? () => setFixturePhoto('Sample camera capture.jpg')
                : () => { selectPhoto(true); }}
              onImportDocument={handleImportComposerDoc}
              onOpenTools={() => openAgenda()}
              onOpenLibrary={() => showSection('Library')}
              onVoice={voice.open}
              onCancelVoice={voice.cancel}
              voiceStatus={voice.status}
              voiceRecording={voice.recording}
              voiceAvailable={voice.available}
              attachment={fixture ? {
                label: fixturePhoto ? 'Remove preview photo' : 'Attach preview photo',
                active: !!fixturePhoto,
                onPress: () => setFixturePhoto(prev => (prev ? undefined : 'Field guide photo.jpg')),
              } : {
                label: 'Photos',
                active: !!vision.input,
                progress: vision.progress,
                onCancelDownload: () => { vision.cancel().catch(() => {}); },
                onPress: () => { selectPhoto(false); },
              }}
            />
          </View>
        </View>
        {!keyboardVisible && section !== 'Chat' && (
          <View style={[styles.floatingDockWrap, { paddingBottom: bottom }]} pointerEvents="box-none">
            <DaybookTabs current={section} onSelect={showSection} onTools={() => openAgenda()} />
          </View>
        )}
        {!sidebarOpen && <View {...edgeSwipe.panHandlers} style={styles.edgeZone} />}
      </SafeAreaView>

      <SidebarDrawer
        open={sidebarOpen}
        section={section}
        agendaCount={todayAgendaCount}
        modelLabel={activeModelLabel}
        sessions={sessions}
        activeSession={activeSession}
        temporary={temporary}
        workspace={workspace}
        busy={busy}
        onClose={() => setSidebarOpen(false)}
        onSelectSection={next => { setSidebarOpen(false); showSection(next); }}
        onNewChat={() => { setSidebarOpen(false); selectSession(); showSection('Chat'); }}
        onTemporary={() => { setSidebarOpen(false); startTemporary(); showSection('Chat'); }}
        onSelectSession={id => { setSidebarOpen(false); selectSession(id); showSection('Chat'); }}
        onDeleteSession={deleteSavedSession}
        onSelectWorkspace={id => { chooseWorkspace(id); }}
        onCreateWorkspace={name => { createWorkspace(name); }}
        onOpenTools={() => { setSidebarOpen(false); openAgenda(); }}
        onOpenModels={() => { setSidebarOpen(false); setSettings('models'); }}
        onOpenSettings={() => { setSidebarOpen(false); setSettings('main'); }}
        onSetAppearanceMode={setAppearanceMode}
      />

      {docsOpen && (
        <DocumentSheet library={documents} citation={citation}
          onClose={() => setDocsOpen(false)}
          onRemove={() => {
            if (orchestrator.isGenerating) orchestrator.stop();
            orchestrator.invalidateRecall();
          }}
          onAsk={question => { setDocsOpen(false); send(`Ask documents: ${question}`); }} />
      )}
      {memoryOpen && <MemorySheet memory={memory} onChange={invalidateRecall} onClose={() => setMemoryOpen(false)} />}

      {sessionsOpen && (
        <SessionSheet
          sessions={sessions}
          active={activeSession}
          workspace={workspace}
          busy={busy}
          crossChat={crossChat}
          onClose={() => setSessionsOpen(false)}
          onSelect={selectSession}
          onTemporary={startTemporary}
          onWorkspace={chooseWorkspace}
          onCreateWorkspace={createWorkspace}
          onClear={doClear}
          onDelete={deleteSavedSession}
          onRecall={enabled => {
            try {
              if (!enabled) {
                orchestrator.setCrossChatRecall(false);
                onRecallChange(false);
              }
              sessions.saveRecall(enabled);
              if (enabled) {
                orchestrator.setCrossChatRecall(true);
                onRecallChange(true);
              }
            } catch {
              Alert.alert('Could not save the recall preference');
            }
          }}
        />
      )}

      {agendaOpen && (
        <AgendaSheet
          services={agenda}
          request={agendaRequest}
          editing={editingEvent}
          onClose={() => { setAgendaOpen(false); setAgendaRequest(undefined); setEditingEvent(undefined); }}
          onSaved={(item, origin) => {
            if (origin.kind !== 'chat' || origin.sessionId !== orchestrator.sessionId) return;
            try {
              orchestrator.addLocalNote('Agenda entry saved.', { kind: 'agenda', id: item.id });
            } catch {
              Alert.alert('Event saved', 'The receipt is available in your agenda.');
            }
          }}
        />
      )}

      <ModelSheet
        open={!!settings}
        onClose={() => setSettings(undefined)}
        title={settings === 'models' ? 'Models' : settings === 'download' ? 'Model download' : settings === 'appearance' ? 'Appearance' : 'Settings'}>
        {settings === 'download' && <>
          <DaybookAction label="‹ Models" onPress={() => setSettings('models')} />
          {downloadDetails}
        </>}
        {(settings === 'models' || settings === 'appearance') &&
          <DaybookAction label="‹ Settings" onPress={() => setSettings('main')} />}
        {settings === 'main' && <>
          <DaybookAction label={`Models · ${fixture ? 'MiniCPM 1B' : modelPath ? getModelById(modelId).shortLabel : 'Choose a model'}`}
            onPress={() => setSettings('models')} />
          {__DEV__ && lastTps !== null && <Text style={styles.preferenceMeta}>{lastTps} tokens/sec</Text>}
          <DaybookAction label="Appearance" onPress={() => setSettings('appearance')} />
          <DaybookAction label="History & Workspaces" onPress={() => { setSettings(undefined); setSessionsOpen(true); }} />
          <DaybookAction
            label={braveApiKey ? 'Brave Search API · Key set' : 'Brave Search API · Optional'}
            onPress={() => {
              if (braveApiKey) {
                setBraveApiKey('');
                Alert.alert('Brave API key cleared', 'Switched back to free Wikipedia/Open-Meteo/DuckDuckGo lookup.');
              } else {
                Alert.alert(
                  'Configure Brave Search API',
                  'Set a Brave Search API key locally via storage or keep using free Wikipedia/Open-Meteo lookup.',
                );
              }
            }}
          />
          <DaybookAction label="Clear web search cache" onPress={() => {
            clearWebSearchCache();
            Alert.alert('Web search cache cleared', 'All cached public search snippets have been removed.');
          }} />
          <Text style={styles.preferenceMeta}>
            Web search is off by default. When enabled, only a sanitized public query and your IP address are sent to Wikipedia/DuckDuckGo over HTTPS.
          </Text>
          <Text accessibilityRole="header" style={styles.preferenceTitle}>Conversation mode</Text>
          <PersonaChips active={persona} onPick={pickPersona} />
          {__DEV__ && fixture && <>
            <Text accessibilityRole="header" style={styles.preferenceTitle}>Preview fixtures</Text>
            <DaybookAction label="Load sample day" onPress={() => {
              setSettings(undefined);
              seedDaybook(agenda.commands, documents).catch(error => Alert.alert('Sample day', String(error)));
              showSection('Today');
            }} />
            <DaybookAction label="Open long conversation" disabled={busy} onPress={() => {
              startTemporary();
              orchestrator.restore(longDaybookChat());
              setSettings(undefined);
            }} />
          </>}
        </>}
        {settings === 'appearance' && <AppearanceSheet inline commands={agenda.commands} onClose={() => setSettings('main')} />}
        {settings === 'models' && <>
          {!!downloadStatus && <DaybookAction label={downloadStatus} onPress={() => setSettings('download')} />}
          <ModelCatalogPicker
            selectedId={modelId}
            activeId={engineReady && modelPath && !fixture ? modelId : undefined}
            installedIds={modelPath ? new Set([...installedModelIds, modelId]) : installedModelIds}
            deviceMemoryMb={memorySize}
            fixture={fixture}
            onSelect={async id => {
              if (fixture) return;
              const result = await onSelectModel(id);
              if (result) setSettings(current => current === 'models' ? (result === 'download' ? 'download' : undefined) : current);
            }}
            onDelete={fixture ? undefined : deleteModelById}
          />
        </>}
      </ModelSheet>
    </KeyboardAvoidingView>
  );
}

const makeStyles = (palette: Palette) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: palette.paper },
  flex: { flex: 1 },
  downloadBannerWrap: { alignSelf: 'center', marginTop: 6, marginBottom: 2, zIndex: 12 },
  downloadStatus: { paddingHorizontal: 14, paddingVertical: 6, gap: 4, alignItems: 'center' },
  downloadStatusText: { color: palette.pine, fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  downloadTrack: { width: 120, height: 2, borderRadius: 1, backgroundColor: palette.lineSoft, overflow: 'hidden' },
  downloadFill: { height: '100%', backgroundColor: palette.pine, borderRadius: 1 },
  hidden: { display: 'none' },
  composerDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 15,
  },
  floatingDockWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 15,
  },
  edgeZone: { position: 'absolute', left: 0, top: 64, bottom: 72, width: 20, zIndex: 10 },
  errWrap: {
    marginHorizontal: 20,
    marginTop: 12,
    padding: 16,
    borderRadius: 16,
    backgroundColor: palette.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: palette.line,
  },
  errTitle: { fontSize: 17, color: palette.ink, fontWeight: '600' },
  errBody: { marginTop: 6, fontSize: 14, color: palette.danger, lineHeight: 20 },
  errBtn: { marginTop: 14, backgroundColor: palette.pine, borderRadius: 14, minHeight: 44, paddingHorizontal: 16, paddingVertical: 12, alignItems: 'center', justifyContent: 'center' },
  errBtnText: { color: palette.onAccent, fontWeight: '600', fontSize: 15 },
  dangerBtn: { marginTop: 16, minHeight: 46, justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: palette.danger, borderRadius: 14, padding: 13, alignItems: 'center' },
  dangerText: { color: palette.danger, fontWeight: '600', fontSize: 15 },
  preferenceTitle: { color: palette.muted, marginTop: 22, fontSize: 11, fontWeight: '600', letterSpacing: 1.4, textTransform: 'uppercase' },
  preferenceMeta: { color: palette.muted, fontSize: 13, marginTop: 2, fontVariant: ['tabular-nums'] },
});

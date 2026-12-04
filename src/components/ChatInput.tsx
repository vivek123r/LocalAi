import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { radius, useThemedStyles, type Palette } from '../theme';
import { FolioIcon, type FolioIconName } from './FolioIcon';
import { FolioSurface } from './FolioSurface';
import {
  useFolioSettle,
  usePopoverTransition,
  usePressScale,
  useStaggeredItem,
  useTactile,
} from './motion';
import { useReduceMotion } from './useReduceMotion';

export interface ComposerAttachmentPreview {
  id: string;
  kind: 'photo' | 'doc' | 'voice' | 'search';
  label: string;
  detail?: string;
  imagePath?: string;
  onPress?: () => void;
  onRemove: () => void;
}

interface Props {
  ready: boolean;
  generating: boolean;
  draft?: string;
  onDraftChange?: (text: string) => void;
  onSend: (text: string) => boolean | void | Promise<boolean | void>;
  onStop: () => void;
  suggestion?: { text: string };
  attachment?: { label: string; active: boolean; progress?: number; onCancelDownload?: () => void; onPress: () => void };
  previews?: ComposerAttachmentPreview[];
  onOpenCamera?: () => void;
  onImportDocument?: () => void;
  onOpenTools?: () => void;
  onOpenLibrary?: () => void;
  onVoice?: () => void;
  onCancelVoice?: () => void;
  voiceStatus?: string;
  voiceRecording?: boolean;
  voiceAvailable?: boolean;
  webSearchEnabled?: boolean;
  onToggleWebSearch?: () => void;
  webSearchStatus?: string;
  onCancelWebSearch?: () => void;
}

interface MenuEntry {
  key: string;
  icon: FolioIconName;
  label: string;
  hint: string;
  active?: boolean;
  muted?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

function MenuActionRow({
  entry,
  index,
  visible,
  reduceMotion,
  onClose,
}: {
  entry: MenuEntry;
  index: number;
  visible: boolean;
  reduceMotion: boolean;
  onClose: () => void;
}) {
  const { palette, styles } = useThemedStyles(makeStyles);
  const tactile = useTactile();
  const { opacity, translateY } = useStaggeredItem(visible, index, reduceMotion);
  const { scale, onPressIn, onPressOut } = usePressScale(reduceMotion);

  return (
    <Animated.View style={{ opacity, transform: [{ translateY }, { scale }] }}>
      <Pressable
        accessibilityRole="menuitem"
        accessibilityLabel={`${entry.label}. ${entry.hint}`}
        disabled={entry.disabled}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        onPress={() => {
          tactile('selection');
          onClose();
          entry.onPress();
        }}
        style={({ pressed }) => [
          styles.menuRow,
          entry.active && styles.menuRowActive,
          pressed && styles.pressed,
        ]}>
        <View style={[styles.menuIconWrap, entry.active && styles.menuIconWrapActive]}>
          <FolioIcon
            name={entry.icon}
            size={16}
            color={entry.active ? palette.pine : entry.muted ? palette.muted : palette.ink}
          />
        </View>
        <View style={styles.menuTextWrap}>
          <Text style={[styles.menuLabel, entry.active && styles.menuLabelActive]}>{entry.label}</Text>
          <Text style={styles.menuHint} numberOfLines={1}>{entry.hint}</Text>
        </View>
      </Pressable>
    </Animated.View>
  );
}

function PreviewChip({
  item,
  reduceMotion,
}: {
  item: ComposerAttachmentPreview;
  reduceMotion: boolean;
}) {
  const { palette, styles } = useThemedStyles(makeStyles);
  const tactile = useTactile();
  const { opacity, translateY } = useFolioSettle(reduceMotion, item.id);

  return (
    <Animated.View style={{ opacity, transform: [{ translateY }] }}>
      <FolioSurface borderRadius={radius.sm} tone="card" style={styles.previewChip}>
        <FolioIcon
          name={item.kind === 'photo' ? 'photo' : item.kind === 'voice' ? 'mic' : item.kind === 'search' ? 'search' : 'doc'}
          size={14}
          color={palette.pine}
        />
        <Pressable
          disabled={!item.onPress}
          onPress={() => { if (item.onPress) { tactile('selection'); item.onPress(); } }}
          style={styles.previewText}>
          <Text style={styles.previewLabel} numberOfLines={1}>{item.label}</Text>
          {!!item.detail && <Text style={styles.previewDetail} numberOfLines={1}>{item.detail}</Text>}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Remove ${item.label}`}
          hitSlop={6}
          onPress={() => { tactile('selection'); item.onRemove(); }}
          style={({ pressed }) => [styles.previewRemove, pressed && styles.pressed]}>
          <FolioIcon name="close" size={12} color={palette.muted} />
        </Pressable>
      </FolioSurface>
    </Animated.View>
  );
}

export function ChatInput({
  ready, generating, draft, onDraftChange, onSend, onStop, suggestion,
  attachment, previews, onOpenCamera, onImportDocument, onOpenTools, onOpenLibrary,
  onVoice, onCancelVoice, voiceStatus, voiceRecording = false, voiceAvailable = false,
  webSearchEnabled = false, onToggleWebSearch, webSearchStatus, onCancelWebSearch,
}: Props) {
  const { palette, styles } = useThemedStyles(makeStyles);
  const tactile = useTactile();
  const reduceMotion = useReduceMotion();
  const [localValue, setLocalValue] = useState(draft ?? '');
  const [trayOpen, setTrayOpen] = useState(false);
  const [menuBottom, setMenuBottom] = useState(84);
  const plusRef = useRef<View>(null);
  const value = draft !== undefined ? draft : localValue;
  const setValue = (next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setLocalValue(next);
  };

  const { height, fontScale } = useWindowDimensions();
  const ios = Platform.OS === 'ios';
  const minHeight = Math.max(38, Math.ceil(22 * fontScale) + 10);
  const maxHeight = Math.max(minHeight, Math.min(132, Math.floor(height * 0.22)));
  const disabled = !ready || !value.trim();

  const closeTray = useCallback(() => setTrayOpen(false), []);
  const menuAnim = usePopoverTransition(trayOpen, reduceMotion);
  const plusPress = usePressScale(reduceMotion);
  const sendPress = usePressScale(reduceMotion);
  const plusRotation = menuAnim.progress.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '45deg'],
  });

  useEffect(() => {
    if (suggestion && !value) setValue(suggestion.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion]);

  useEffect(() => {
    if (!trayOpen || Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setTrayOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [trayOpen]);

  const send = () => {
    const t = value.trim();
    if (!t || !ready || generating) return;
    tactile('light');
    if (onSend(t) === false) return;
    setValue('');
    setTrayOpen(false);
    if (ios) Keyboard.dismiss();
  };

  const menuEntries: MenuEntry[] = [];
  if (attachment) {
    menuEntries.push({
      key: 'photos',
      icon: 'photo',
      label: attachment.active ? 'Remove photo' : 'Photos',
      hint: attachment.active ? 'Clear attached image' : 'Choose from library',
      active: attachment.active,
      disabled: generating,
      onPress: attachment.onPress,
    });
  }
  if (onOpenCamera) {
    menuEntries.push({
      key: 'camera',
      icon: 'camera',
      label: 'Camera',
      hint: 'Capture or attach image',
      disabled: generating,
      onPress: onOpenCamera,
    });
  }
  if (onImportDocument || onOpenLibrary) {
    menuEntries.push({
      key: 'documents',
      icon: 'doc',
      label: 'Documents',
      hint: 'Import PDF, TXT, or Markdown',
      disabled: generating,
      onPress: onImportDocument ?? onOpenLibrary!,
    });
  }
  if (onOpenTools) {
    menuEntries.push({
      key: 'tools',
      icon: 'tools',
      label: 'Tools',
      hint: 'Agenda, reminders & calculator',
      onPress: onOpenTools,
    });
  }
  if (onVoice) {
    menuEntries.push({
      key: 'voice',
      icon: 'mic',
      label: voiceRecording ? 'Stop voice' : 'Voice',
      hint: voiceRecording
        ? 'Finish speech capture'
        : voiceAvailable
          ? 'Dictate into composer'
          : 'Requires whisper.rn on device',
      active: voiceRecording,
      muted: !voiceAvailable && !voiceRecording,
      disabled: generating,
      onPress: onVoice,
    });
  }

  if (onToggleWebSearch) {
    menuEntries.push({
      key: 'web-search',
      icon: 'search',
      label: webSearchEnabled ? 'Disable web search' : 'Search the web',
      hint: webSearchEnabled ? 'Return to offline-only chat' : 'Send minimal public query only',
      active: webSearchEnabled,
      disabled: generating,
      onPress: onToggleWebSearch,
    });
  }

  const hasTray = menuEntries.length > 0;

  return (
    <View style={styles.wrap}>
      {attachment?.progress !== undefined && (
        <View style={styles.statusRow}>
          <Text style={styles.attachmentStatus} accessibilityLiveRegion="polite">
            Vision add-on · {Math.round(attachment.progress * 100)}%
          </Text>
          {attachment.onCancelDownload && (
            <Pressable accessibilityRole="button" onPress={attachment.onCancelDownload}>
              <Text style={styles.statusCancel}>Cancel</Text>
            </Pressable>
          )}
        </View>
      )}
      {!!voiceStatus && (
        <View style={styles.statusRow}>
          <Text style={styles.attachmentStatus} accessibilityLiveRegion="polite">
            {voiceStatus}
          </Text>
          {onCancelVoice && (
            <Pressable accessibilityRole="button" onPress={onCancelVoice}>
              <Text style={styles.statusCancel}>Cancel</Text>
            </Pressable>
          )}
        </View>
      )}

      {!!webSearchStatus && (
        <View style={styles.statusRow}>
          <Text style={styles.attachmentStatus} accessibilityLiveRegion="polite">
            {webSearchStatus}
          </Text>
          {onCancelWebSearch && (
            <Pressable accessibilityRole="button" onPress={onCancelWebSearch}>
              <Text style={styles.statusCancel}>Cancel</Text>
            </Pressable>
          )}
        </View>
      )}

      {!!previews?.length && (
        <View style={styles.previewRow}>
          {previews.map(item => (
            <PreviewChip key={item.id} item={item} reduceMotion={reduceMotion} />
          ))}
        </View>
      )}

      {menuAnim.mounted && hasTray && (
        <Modal
          visible
          transparent
          statusBarTranslucent
          animationType="none"
          onRequestClose={closeTray}>
          <View style={[styles.modalHost, { paddingBottom: menuBottom }]}>
            <Pressable
              accessible={false}
              onPress={closeTray}
              style={styles.dismissBackdrop}
            />
            <Animated.View
              accessibilityRole="menu"
              style={[
                styles.menuAnchor,
                {
                  opacity: menuAnim.opacity,
                  transform: [{ translateY: menuAnim.translateY }, { scale: menuAnim.scale }],
                },
              ]}>
              <FolioSurface borderRadius={radius.lg} tone="card" intensity="overlay" interactive style={styles.menuCard}>
                <View style={styles.menuList}>
                  {menuEntries.map((entry, idx) => (
                    <MenuActionRow
                      key={entry.key}
                      entry={entry}
                      index={idx}
                      visible={trayOpen}
                      reduceMotion={reduceMotion}
                      onClose={closeTray}
                    />
                  ))}
                </View>
              </FolioSurface>
            </Animated.View>
          </View>
        </Modal>
      )}

      <View style={styles.composerRow}>
        {hasTray && (
          <Animated.View ref={plusRef} style={{ transform: [{ scale: plusPress.scale }] }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={trayOpen ? 'Close actions' : 'Attach or open tools'}
              accessibilityState={{ expanded: trayOpen }}
              disabled={generating}
              onPressIn={plusPress.onPressIn}
              onPressOut={plusPress.onPressOut}
              onPress={() => {
                tactile('selection');
                if (!trayOpen && plusRef.current?.measureInWindow) {
                  plusRef.current.measureInWindow((_x, y) => {
                    if (Number.isFinite(y) && y > 0) {
                      setMenuBottom(Math.max(76, height - y + 10));
                    }
                    setTrayOpen(true);
                  });
                } else {
                  setTrayOpen(v => !v);
                }
              }}
              style={({ pressed }) => [styles.plusWrap, pressed && styles.pressedFade]}>
              <FolioSurface borderRadius={22} tone="card" interactive grouped style={[styles.plusBtn, (trayOpen || attachment?.active) && styles.plusBtnActive]}>
                <Animated.View style={{ transform: [{ rotate: plusRotation }] }}>
                  <FolioIcon
                    name="plus"
                    size={18}
                    color={trayOpen || attachment?.active ? palette.pine : palette.ink}
                    weight="medium"
                  />
                </Animated.View>
              </FolioSurface>
            </Pressable>
          </Animated.View>
        )}

        <FolioSurface borderRadius={radius.xl} tone="card" interactive grouped style={styles.pill}>
          <View style={styles.pillRow}>
            <TextInput
              value={value}
              onChangeText={setValue}
              placeholder="Message Verdant…"
              placeholderTextColor={palette.muted}
              accessibilityLabel={ios ? 'Message' : undefined}
              multiline
              numberOfLines={1}
              maxLength={4000}
              onSubmitEditing={ios ? undefined : send}
              submitBehavior={ios ? 'newline' : undefined}
              blurOnSubmit={ios ? undefined : false}
              style={[styles.input, ios && { minHeight, maxHeight }]}
              returnKeyType={ios ? 'default' : 'send'}
            />
            {onVoice && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={voiceRecording ? 'Stop voice input' : 'Voice input'}
                onPress={() => { tactile('selection'); closeTray(); onVoice(); }}
                style={({ pressed }) => [styles.toolIconBtn, voiceRecording && styles.toolIconBtnActive, pressed && styles.pressed]}>
                <FolioIcon name="mic" size={15} color={voiceRecording ? palette.pine : voiceAvailable ? palette.muted : palette.faint} />
              </Pressable>
            )}
            {onOpenTools && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Quick tools"
                onPress={() => { tactile('selection'); closeTray(); onOpenTools(); }}
                style={({ pressed }) => [styles.toolIconBtn, pressed && styles.pressed]}>
                <FolioIcon name="sliders" size={15} color={palette.muted} />
              </Pressable>
            )}
            <Animated.View style={{ transform: [{ scale: sendPress.scale }] }}>
              {generating ? (
                <Pressable
                  accessibilityRole="button"
                  onPressIn={sendPress.onPressIn}
                  onPressOut={sendPress.onPressOut}
                  onPress={() => { tactile('light'); onStop(); }}
                  style={({ pressed }) => [styles.sendBtn, styles.stopBtn, pressed && styles.sendPressed]}
                  accessibilityLabel="Stop generating">
                  <FolioIcon name="stop" size={14} color={palette.paper} />
                </Pressable>
              ) : (
                <Pressable
                  onPressIn={disabled ? undefined : sendPress.onPressIn}
                  onPressOut={disabled ? undefined : sendPress.onPressOut}
                  onPress={send}
                  disabled={disabled}
                  accessibilityRole="button"
                  style={({ pressed }) => [
                    styles.sendBtn,
                    disabled ? styles.sendDisabled : styles.sendEnabled,
                    pressed && !disabled && styles.sendPressed,
                  ]}
                  accessibilityLabel="Send message">
                  <FolioIcon
                    name="arrow-up"
                    size={16}
                    color={disabled ? palette.muted : palette.onAccent}
                    weight="semibold"
                  />
                </Pressable>
              )}
            </Animated.View>
          </View>
        </FolioSurface>
      </View>
    </View>
  );
}

const makeStyles = (palette: Palette) => StyleSheet.create({
  wrap: {
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 10,
    backgroundColor: 'transparent',
    zIndex: 20,
  },
  modalHost: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 14,
  },
  dismissBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: palette.scrim,
    opacity: 0.65,
  },
  menuAnchor: {
    alignSelf: 'flex-start',
    width: '100%',
    maxWidth: 280,
    marginBottom: 10,
    zIndex: 35,
  },
  menuCard: {
    ...Platform.select({
      ios: { shadowColor: palette.shadow, shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.9, shadowRadius: 22 },
      web: { boxShadow: `0 12px 32px ${palette.shadow}` } as object,
      default: { elevation: 8 },
    }),
  },
  menuList: {
    padding: 6,
    gap: 2,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: radius.md,
  },
  menuRowActive: { backgroundColor: palette.mintSoft },
  menuIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: palette.paperDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuIconWrapActive: { backgroundColor: palette.card },
  menuTextWrap: { flex: 1 },
  menuLabel: { color: palette.ink, fontSize: 14, fontWeight: '600' },
  menuLabelActive: { color: palette.pine },
  menuHint: { color: palette.muted, fontSize: 11.5, marginTop: 1 },

  previewRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  previewChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: palette.line,
    maxWidth: '92%',
  },
  previewText: { flexShrink: 1 },
  previewLabel: { color: palette.ink, fontSize: 12.5, fontWeight: '600' },
  previewDetail: { color: palette.muted, fontSize: 11, marginTop: 1 },
  previewRemove: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },

  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    zIndex: 30,
  },
  plusWrap: { borderRadius: 22, marginBottom: 1 },
  plusBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: palette.line,
  },
  plusBtnActive: { borderColor: palette.pine },

  pill: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: palette.line,
    ...Platform.select({
      ios: { shadowColor: palette.shadow, shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.85, shadowRadius: 14 },
      web: { boxShadow: `0 4px 18px ${palette.shadow}` } as object,
      default: { elevation: 3 },
    }),
  },
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 4,
    gap: 4,
  },
  input: {
    flex: 1,
    fontSize: 15.5,
    lineHeight: 22,
    minHeight: 36,
    maxHeight: 120,
    color: palette.ink,
    paddingVertical: 6,
  },
  toolIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolIconBtnActive: { backgroundColor: palette.mintSoft },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 10, paddingBottom: 6 },
  attachmentStatus: { color: palette.muted, fontSize: 12 },
  statusCancel: { color: palette.pine, fontSize: 12, fontWeight: '600' },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendEnabled: { backgroundColor: palette.pine },
  stopBtn: { backgroundColor: palette.ink },
  sendDisabled: { backgroundColor: palette.cardTint },
  sendPressed: { opacity: 0.84 },
  pressed: { backgroundColor: palette.cardTint },
  pressedFade: { opacity: 0.78 },
});

import React, { type ReactNode } from 'react';
import { Platform, StyleSheet, UIManager, View, requireNativeComponent, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import type { MaterialMode } from '../services/appearance';
import { useAppearance } from '../theme';

interface NativeGlassProps extends ViewProps {
  material: MaterialMode;
  intensity?: 'subtle' | 'overlay';
  isDark: boolean;
  cornerRadius: number;
  fallbackColor: string;
  glassTint?: string;
  interactive?: boolean;
  grouped?: boolean;
}

const hasNativeGlass =
  (Platform.OS === 'ios' || Platform.OS === 'android') &&
  !!UIManager.getViewManagerConfig?.('VerdantGlassView');
const NativeGlass = hasNativeGlass ? requireNativeComponent<NativeGlassProps>('VerdantGlassView') : null;

export function rgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export type SurfaceTone = 'card' | 'paper' | 'content';
export type SurfaceIntensity = 'subtle' | 'overlay';

export function resolveOverlayProtectionAlpha(
  effective: MaterialMode,
  dark: boolean,
  intensity: SurfaceIntensity = 'subtle',
): number {
  if (intensity !== 'overlay' || effective === 'solid') return 0;
  return effective === 'glass' ? (dark ? 0.62 : 0.72) : (dark ? 0.84 : 0.88);
}

export function resolveGlassTint(
  tone: SurfaceTone,
  intensity: SurfaceIntensity,
  baseHex: string,
): string | undefined {
  if (intensity === 'overlay' || tone === 'content') return baseHex;
  return undefined;
}

export function resolveSurfaceOpacity(
  effective: MaterialMode,
  dark: boolean,
  tone: SurfaceTone,
  intensity: SurfaceIntensity = 'subtle',
): number {
  if (effective === 'solid') return 1;
  if (tone === 'content') return dark ? 0.94 : 0.96;
  if (intensity === 'overlay') {
    if (effective === 'frosted') return dark ? 0.88 : 0.90;
    return dark ? 0.80 : 0.84;
  }
  if (effective === 'frosted') return dark ? 0.74 : 0.78;
  return dark ? 0.36 : 0.42;
}

/**
 * Adaptive material container supporting Solid, Frosted, and Liquid Glass.
 * Separates backdrop/material rendering from sharp, opaque foreground content
 * and preserves optical edge highlights without being overwritten by caller borderColor.
 */
export function FolioSurface({
  children,
  style,
  borderRadius = 20,
  tone = 'card',
  intensity = 'subtle',
  interactive = false,
  grouped = false,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  borderRadius?: number;
  tone?: SurfaceTone;
  intensity?: SurfaceIntensity;
  interactive?: boolean;
  grouped?: boolean;
}) {
  const { palette, dark, material, reduceTransparency } = useAppearance();
  const baseHex = tone === 'content' || tone === 'card' ? palette.card : palette.paper;
  const effective: MaterialMode = reduceTransparency ? 'solid' : material;
  const alpha = resolveSurfaceOpacity(effective, dark, tone, intensity);
  const blurRadius = intensity === 'overlay' ? (effective === 'glass' ? 36 : 22) : (effective === 'glass' ? 26 : 14);

  const webMaterialStyle: ViewStyle | undefined = Platform.OS === 'web'
    ? effective === 'solid'
      ? ({
        backgroundColor: baseHex,
        borderColor: palette.line,
        boxShadow: dark
          ? '0 2px 10px rgba(0,0,0,0.32)'
          : '0 2px 8px rgba(18,28,20,0.07)',
      } as unknown as ViewStyle)
      : effective === 'frosted'
        ? ({
          backgroundColor: rgba(baseHex, alpha),
          backdropFilter: `blur(${blurRadius}px) saturate(122%)`,
          WebkitBackdropFilter: `blur(${blurRadius}px) saturate(122%)`,
          borderColor: rgba(palette.line, 0.9),
          boxShadow: dark
            ? 'inset 0 1px 0 rgba(255,255,255,0.06), 0 6px 18px rgba(0,0,0,0.26)'
            : 'inset 0 1px 0 rgba(255,255,255,0.55), 0 6px 18px rgba(18,28,20,0.08)',
        } as unknown as ViewStyle)
        : ({
          backgroundColor: rgba(baseHex, alpha),
          backgroundImage: dark
            ? `linear-gradient(155deg, ${rgba('#FFFFFF', intensity === 'overlay' ? 0.08 : 0.14)} 0%, ${rgba(baseHex, 0.08)} 48%, ${rgba(palette.pine, 0.10)} 100%)`
            : `linear-gradient(155deg, ${rgba('#FFFFFF', intensity === 'overlay' ? 0.46 : 0.72)} 0%, ${rgba(baseHex, 0.08)} 52%, ${rgba(palette.pine, 0.08)} 100%)`,
          backdropFilter: `blur(${blurRadius}px) saturate(${intensity === 'overlay' ? 165 : 210}%) brightness(${intensity === 'overlay' ? 1.03 : 1.08})`,
          WebkitBackdropFilter: `blur(${blurRadius}px) saturate(${intensity === 'overlay' ? 165 : 210}%) brightness(${intensity === 'overlay' ? 1.03 : 1.08})`,
          borderColor: dark ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.86)',
          boxShadow: dark
            ? `inset 0 1.5px 0 rgba(255,255,255,0.34), inset 0 -1px 0 rgba(255,255,255,0.08), 0 12px 32px rgba(0,0,0,0.42), 0 0 0 0.5px ${rgba(palette.pine, 0.22)}`
            : `inset 0 1.5px 0 rgba(255,255,255,0.96), inset 0 -1px 0 rgba(255,255,255,0.38), 0 12px 28px rgba(18,28,20,0.14), 0 0 0 0.5px ${rgba(palette.pine, 0.14)}`,
        } as unknown as ViewStyle)
    : undefined;

  const overlayProtectionAlpha = resolveOverlayProtectionAlpha(effective, dark, intensity);

  const glassBorderOverride: ViewStyle | undefined = effective === 'glass'
    ? {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: dark ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.86)',
      borderTopColor: dark ? 'rgba(255,255,255,0.38)' : 'rgba(255,255,255,0.96)',
    }
    : effective === 'frosted'
      ? { borderWidth: StyleSheet.hairlineWidth, borderColor: rgba(palette.line, 0.9) }
      : undefined;

  return (
    <View
      // @ts-expect-error web-only className for interactive specular hover highlight
      className={Platform.OS === 'web' && effective === 'glass' && interactive ? 'verdant-glass-interactive' : undefined}
      style={[
        styles.clip,
        {
          borderRadius,
          backgroundColor: Platform.OS === 'web'
            ? undefined
            : NativeGlass && effective !== 'solid'
              ? undefined
              : effective === 'solid'
                ? baseHex
                : rgba(baseHex, alpha),
        },
        style,
        Platform.OS !== 'web' && NativeGlass && effective !== 'solid'
          ? styles.transparentBg
          : undefined,
        webMaterialStyle,
        glassBorderOverride,
      ]}>
      {NativeGlass && effective !== 'solid' && (
        <NativeGlass
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          material={effective}
          intensity={intensity}
          isDark={dark}
          cornerRadius={borderRadius}
          fallbackColor={baseHex}
          glassTint={resolveGlassTint(tone, intensity, baseHex)}
          interactive={interactive}
          grouped={grouped}
        />
      )}
      {Platform.OS !== 'web' && intensity === 'overlay' && effective !== 'solid' && (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: rgba(baseHex, overlayProtectionAlpha) },
          ]}
        />
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  transparentBg: { backgroundColor: 'transparent' },
});

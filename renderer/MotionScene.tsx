import React from 'react';
import { AbsoluteFill, useCurrentFrame, useVideoConfig, interpolate, spring } from 'remotion';

export type MotionProps = {
  mode: 'full_scene' | 'overlay';
  preset: string;
  title: string;
  subtitle?: string;
  accentColor?: string;
  secondaryColor?: string;
  refId?: string;
  durationInFrames?: number;
  portrait?: boolean;
};

export const MotionScene: React.FC<MotionProps> = ({
  mode = 'full_scene',
  preset = 'opening_intro',
  title = 'LASTCORE ECOSYSTEM',
  subtitle = 'THE FUTURE WE BUILD',
  accentColor = '#F5C451',
  secondaryColor = '#22D3EE',
  refId = '',
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const enter = spring({ frame, fps, config: { damping: 14, stiffness: 90 } });
  const exit = interpolate(
    frame,
    [Math.max(1, durationInFrames - 14), durationInFrames],
    [1, 0],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }
  );
  const alpha = Math.min(enter, exit);
  const slideY = interpolate(enter, [0, 1], [36, 0]);
  const lineW = interpolate(frame, [4, 28], [0, 100], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const pulse = 0.75 + 0.25 * Math.sin(frame / 10);

  if (mode === 'overlay') {
    if (preset === 'lower_third') {
      return (
        <AbsoluteFill style={{ backgroundColor: 'transparent', justifyContent: 'flex-end', padding: '0 64px 56px', fontFamily: 'Inter, system-ui, sans-serif' }}>
          <div style={{
            opacity: alpha,
            transform: `translateY(${slideY}px)`,
            display: 'inline-flex',
            flexDirection: 'column',
            maxWidth: '72%',
            background: 'rgba(11, 13, 18, 0.82)',
            borderLeft: `5px solid ${accentColor}`,
            borderRadius: '0 10px 10px 0',
            padding: '16px 26px',
            boxShadow: `0 12px 32px rgba(0,0,0,0.45)`,
          }}>
            <div style={{ fontSize: 34, fontWeight: 800, color: '#F8FAFC', letterSpacing: 1.2 }}>{title}</div>
            {subtitle ? <div style={{ fontSize: 20, color: accentColor, marginTop: 4, fontWeight: 600 }}>{subtitle}</div> : null}
          </div>
        </AbsoluteFill>
      );
    }
    if (preset === 'hud' || preset === 'screen_graphics') {
      return (
        <AbsoluteFill style={{ backgroundColor: 'transparent', padding: 38, fontFamily: 'ui-monospace, monospace' }}>
          <div style={{
            opacity: alpha,
            border: `2px solid ${secondaryColor}`,
            borderRadius: 12,
            width: '100%',
            height: '100%',
            boxSizing: 'border-box',
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: secondaryColor, fontSize: 18 }}>
              <span>● {title}</span>
              <span style={{ opacity: pulse }}>{refId ? `REF:${refId}` : 'LIVE TELEMETRY'}</span>
            </div>
            {subtitle ? (
              <div style={{ alignSelf: 'flex-start', background: 'rgba(11,13,18,0.72)', padding: '10px 18px', borderRadius: 8, color: accentColor, fontSize: 22, fontWeight: 700 }}>
                {subtitle}
              </div>
            ) : null}
          </div>
        </AbsoluteFill>
      );
    }
    // animated_typography / logo_vfx (centered kinetic transparent overlay)
    return (
      <AbsoluteFill style={{ backgroundColor: 'transparent', justifyContent: 'center', alignItems: 'center', padding: 48, fontFamily: 'Inter, system-ui, sans-serif' }}>
        <div style={{
          opacity: alpha,
          transform: `translateY(${slideY}px) scale(${interpolate(enter, [0, 1], [0.94, 1])})`,
          textAlign: 'center',
          background: 'rgba(11, 13, 18, 0.58)',
          padding: '22px 42px',
          borderRadius: 14,
          border: `1px solid ${accentColor}66`,
        }}>
          <div style={{ fontSize: 48, fontWeight: 800, color: '#FFFFFF', letterSpacing: 2, textShadow: `0 0 24px ${secondaryColor}66` }}>{title}</div>
          <div style={{ width: `${lineW}%`, height: 3, background: `linear-gradient(90deg, ${accentColor}, ${secondaryColor})`, margin: '12px auto', borderRadius: 2 }} />
          {subtitle ? <div style={{ fontSize: 24, color: accentColor, fontWeight: 600, letterSpacing: 1 }}>{subtitle}</div> : null}
        </div>
      </AbsoluteFill>
    );
  }

  // Full Scene (opening_intro, character_intro, chapter_break, tech_explainer, infographic, ending_logo)
  const bgScale = interpolate(frame, [0, durationInFrames], [1.0, 1.08]);
  return (
    <AbsoluteFill style={{ backgroundColor: '#090B10', overflow: 'hidden', fontFamily: 'Inter, system-ui, sans-serif' }}>
      <AbsoluteFill style={{
        transform: `scale(${bgScale})`,
        background: `radial-gradient(circle at 25% 30%, ${secondaryColor}22 0%, transparent 48%), radial-gradient(circle at 78% 70%, ${accentColor}1E 0%, transparent 52%), linear-gradient(135deg, #090B10 0%, #111622 100%)`,
      }} />
      <AbsoluteFill style={{
        opacity: 0.16,
        backgroundImage: `linear-gradient(${secondaryColor}33 1px, transparent 1px), linear-gradient(90deg, ${secondaryColor}33 1px, transparent 1px)`,
        backgroundSize: '48px 48px',
      }} />
      <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: 72 }}>
        <div style={{ opacity: alpha, transform: `translateY(${slideY}px)`, textAlign: 'center', maxWidth: '86%' }}>
          <div style={{ fontSize: 18, color: secondaryColor, letterSpacing: 4, textTransform: 'uppercase', marginBottom: 14, fontWeight: 700 }}>
            {preset.replace(/_/g, ' ')}{refId ? ` · ${refId}` : ''}
          </div>
          <div style={{ fontSize: 64, fontWeight: 900, color: '#F8FAFC', letterSpacing: 2.5, lineHeight: 1.15 }}>
            {title}
          </div>
          <div style={{ width: `${lineW * 0.7}%`, height: 4, background: `linear-gradient(90deg, ${accentColor}, ${secondaryColor})`, margin: '22px auto', borderRadius: 3 }} />
          {subtitle ? (
            <div style={{ fontSize: 30, color: accentColor, fontWeight: 600, letterSpacing: 1.2 }}>
              {subtitle}
            </div>
          ) : null}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

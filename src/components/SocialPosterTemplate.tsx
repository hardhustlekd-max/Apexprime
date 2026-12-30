import React, { useEffect } from 'react';
import { BetSelection } from '../core/types.js';
import { getActiveColorThemeId, getSavedThemeMode } from '../core/themeEngine.js';
import { AppLogo } from './ui/AppLogo.js';
import { resolvePosterPalette } from './socialPosterTheme.js';

export interface SocialPosterTemplateProps {
  posterRef: React.RefObject<HTMLDivElement | null>;
  selections: BetSelection[];
  totalOdds: number;
  formatShortPick: (marketKey: string, marketName: string) => string;
}

export function getPosterMetrics(rowCount: number) {
  const rowHeightPx =
    rowCount <= 4
      ? 78
      : rowCount <= 6
      ? 72
      : rowCount <= 8
      ? 66
      : 62;
  const rowGapPx = rowCount <= 6 ? 8 : 6;
  const minPosterHeightPx = rowCount <= 4 ? 620 : rowCount <= 6 ? 710 : 800;
  const isCompactSlip = rowCount <= 7;
  return { rowHeightPx, rowGapPx, minPosterHeightPx, isCompactSlip };
}

/* ============================================================================
   3D Truncated Icosahedron Football Generator (Geometrically Exact Facets)
   ============================================================================ */
interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface ProjectedBallFacet {
  path: string;
  isPentagon: boolean;
  fill: string;
  seamColor: string;
  zDepth: number;
}

function vNorm(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function vDot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function vCross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function vMix(a: Vec3, b: Vec3, wa: number, wb: number): Vec3 {
  return vNorm({
    x: a.x * wa + b.x * wb,
    y: a.y * wa + b.y * wb,
    z: a.z * wa + b.z * wb,
  });
}

function rotatePoint(v: Vec3, rotX: number, rotY: number, rotZ: number): Vec3 {
  // Rotate around X
  const cx = Math.cos(rotX);
  const sx = Math.sin(rotX);
  const x1 = v.x;
  const y1 = v.y * cx - v.z * sx;
  const z1 = v.y * sx + v.z * cx;

  // Rotate around Y
  const cy = Math.cos(rotY);
  const sy = Math.sin(rotY);
  const x2 = x1 * cy + z1 * sy;
  const y2 = y1;
  const z2 = -x1 * sy + z1 * cy;

  // Rotate around Z
  const cz = Math.cos(rotZ);
  const sz = Math.sin(rotZ);
  return {
    x: x2 * cz - y2 * sz,
    y: x2 * sz + y2 * cz,
    z: z2,
  };
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const r = Math.round(a[0] + (b[0] - a[0]) * k);
  const g = Math.round(a[1] + (b[1] - a[1]) * k);
  const bl = Math.round(a[2] + (b[2] - a[2]) * k);
  return `rgb(${r}, ${g}, ${bl})`;
}

const BALL_FACETS: ProjectedBallFacet[] = (() => {
  const phi = (1 + Math.sqrt(5)) / 2;
  const rawIco: Vec3[] = [
    { x: -1, y: phi, z: 0 },
    { x: 1, y: phi, z: 0 },
    { x: -1, y: -phi, z: 0 },
    { x: 1, y: -phi, z: 0 },
    { x: 0, y: -1, z: phi },
    { x: 0, y: 1, z: phi },
    { x: 0, y: -1, z: -phi },
    { x: 0, y: 1, z: -phi },
    { x: phi, y: 0, z: -1 },
    { x: phi, y: 0, z: 1 },
    { x: -phi, y: 0, z: -1 },
    { x: -phi, y: 0, z: 1 },
  ].map(vNorm);

  // Align an icosahedron vertex nicely slightly upper-left facing the camera
  const rotX = 0.72;
  const rotY = -0.24;
  const rotZ = 0.18;
  const icoVerts = rawIco.map((v) => rotatePoint(v, rotX, rotY, rotZ));

  const CX = 60;
  const CY = 56;
  const R = 46;
  const LIGHT = vNorm({ x: -0.44, y: -0.54, z: 0.72 });
  const SUBDIV = 5;

  const projectRingPath = (corners: Vec3[]): string => {
    const pts: string[] = [];
    for (let i = 0; i < corners.length; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      for (let s = 0; s < SUBDIV; s++) {
        const t = s / SUBDIV;
        const p = vMix(a, b, 1 - t, t);
        const px = (CX + p.x * R).toFixed(2);
        const py = (CY + p.y * R).toFixed(2);
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${px},${py}`);
      }
    }
    return `${pts.join(' ')} Z`;
  };

  const facets: ProjectedBallFacet[] = [];

  // 1. 12 Pentagon Faces (centered at each icosahedron vertex)
  for (let i = 0; i < icoVerts.length; i++) {
    const v = icoVerts[i];
    const neighbors = icoVerts.filter((n, idx) => idx !== i && vDot(v, n) > 0.3);
    const ref: Vec3 = Math.abs(v.x) < 0.8 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    const t1 = vNorm(vCross(v, ref));
    const t2 = vNorm(vCross(v, t1));

    neighbors.sort((a, b) => Math.atan2(vDot(a, t2), vDot(a, t1)) - Math.atan2(vDot(b, t2), vDot(b, t1)));
    const corners = neighbors.map((n) => vMix(v, n, 2, 1));
    const center = v;

    if (center.z < -0.25) continue;

    const diffuse = Math.max(0, vDot(center, LIGHT));
    const fill = mixRgb([10, 14, 22], [44, 56, 76], Math.pow(diffuse, 0.85));
    const seamColor = mixRgb([5, 8, 14], [71, 85, 105], diffuse);

    facets.push({
      path: projectRingPath(corners),
      isPentagon: true,
      fill,
      seamColor,
      zDepth: center.z,
    });
  }

  // 2. 20 Hexagon Faces (one per icosahedron triangle)
  for (let i = 0; i < icoVerts.length; i++) {
    for (let j = i + 1; j < icoVerts.length; j++) {
      if (vDot(icoVerts[i], icoVerts[j]) <= 0.3) continue;
      for (let k = j + 1; k < icoVerts.length; k++) {
        if (vDot(icoVerts[i], icoVerts[k]) <= 0.3 || vDot(icoVerts[j], icoVerts[k]) <= 0.3) continue;
        let a = icoVerts[i];
        let b = icoVerts[j];
        let c = icoVerts[k];
        const center = vNorm({ x: a.x + b.x + c.x, y: a.y + b.y + c.y, z: a.z + b.z + c.z });
        if (center.z < -0.25) continue;

        const winding = vCross(
          { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z },
          { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z }
        );
        if (vDot(winding, center) < 0) {
          const tmp = b;
          b = c;
          c = tmp;
        }

        const corners: Vec3[] = [
          vMix(a, b, 2, 1),
          vMix(a, b, 1, 2),
          vMix(b, c, 2, 1),
          vMix(b, c, 1, 2),
          vMix(c, a, 2, 1),
          vMix(c, a, 1, 2),
        ];

        const diffuse = Math.max(0, vDot(center, LIGHT));
        const fill =
          diffuse > 0.55
            ? mixRgb([232, 238, 246], [255, 255, 255], (diffuse - 0.55) / 0.45)
            : mixRgb([74, 88, 108], [232, 238, 246], diffuse / 0.55);
        const seamColor = mixRgb([30, 41, 59], [148, 163, 184], diffuse);

        facets.push({
          path: projectRingPath(corners),
          isPentagon: false,
          fill,
          seamColor,
          zDepth: center.z,
        });
      }
    }
  }

  return facets.sort((a, b) => a.zDepth - b.zDepth);
})();

export const SocialPosterTemplate: React.FC<SocialPosterTemplateProps> = ({
  posterRef,
  selections,
  totalOdds,
  formatShortPick,
}) => {
  /* Phase 1 (quiet pitch): Barlow Condensed was removed from the app shell
     (index.html) — it is used only by this poster. Lazy-load it when the
     poster mounts so first paint for everyone else stays lean. If the font
     fails to load (offline), the 'Oswald' / 'Arial Narrow' / sans-serif
     fallbacks in the inline styles below still render a condensed look. */
  useEffect(() => {
    const id = 'social-poster-barlow-condensed';
    if (document.getElementById(id)) return;
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href =
      'https://fonts.googleapis.com/css2?family=Barlow+Condensed:ital,wght@0,600;0,700;0,800;1,600;1,700;1,800&display=swap';
    document.head.appendChild(link);
  }, []);

  const colorThemeId = getActiveColorThemeId();
  const themeMode = getSavedThemeMode();
  const palette = resolvePosterPalette(colorThemeId, themeMode);

  const rowCount = selections.length;
  const { rowHeightPx, rowGapPx, minPosterHeightPx, isCompactSlip } = getPosterMetrics(rowCount);

  const dateLabel = new Date()
    .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    .toUpperCase();

  return (
    <div className="fixed -left-[9999px] top-0 pointer-events-none select-none" aria-hidden="true">
      <div
        ref={posterRef}
        style={{
          width: '540px',
          minHeight: `${minPosterHeightPx}px`,
          boxSizing: 'border-box',
          position: 'relative',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          background: palette.canvasBg,
          fontFamily:
            "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif",
          color: palette.textPrimary,
        }}
      >
        {/* Theme-Matched Stadium Backdrop, Beams & Geometric Pitch SVG */}
        <svg
          viewBox="0 0 540 960"
          width="540"
          height="960"
          preserveAspectRatio="xMidYMid slice"
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
          }}
        >
          <defs>
            <radialGradient id="poster-sky-glow" cx="50%" cy="18%" r="58%">
              <stop offset="0%" stopColor={palette.skyGlowColor} stopOpacity={palette.isDark ? 0.28 : 0.16} />
              <stop offset="55%" stopColor={palette.skyMidColor} stopOpacity={palette.isDark ? 0.16 : 0.12} />
              <stop offset="100%" stopColor={palette.skyMidColor} stopOpacity="0" />
            </radialGradient>
            <radialGradient id="poster-flood-left" cx="4%" cy="32%" r="38%">
              <stop offset="0%" stopColor={palette.beamColor} stopOpacity={palette.isDark ? 0.28 : 0.12} />
              <stop offset="55%" stopColor={palette.skyGlowColor} stopOpacity={palette.isDark ? 0.08 : 0.04} />
              <stop offset="100%" stopColor={palette.skyGlowColor} stopOpacity="0" />
            </radialGradient>
            <radialGradient id="poster-flood-right" cx="96%" cy="32%" r="38%">
              <stop offset="0%" stopColor={palette.beamColor} stopOpacity={palette.isDark ? 0.28 : 0.12} />
              <stop offset="55%" stopColor={palette.skyGlowColor} stopOpacity={palette.isDark ? 0.08 : 0.04} />
              <stop offset="100%" stopColor={palette.skyGlowColor} stopOpacity="0" />
            </radialGradient>
            <linearGradient id="poster-beam-l" x1="0%" y1="30%" x2="65%" y2="55%">
              <stop offset="0%" stopColor={palette.beamColor} stopOpacity={palette.isDark ? 0.16 : 0.08} />
              <stop offset="100%" stopColor={palette.beamColor} stopOpacity="0" />
            </linearGradient>
            <linearGradient id="poster-beam-r" x1="100%" y1="30%" x2="35%" y2="55%">
              <stop offset="0%" stopColor={palette.beamColor} stopOpacity={palette.isDark ? 0.16 : 0.08} />
              <stop offset="100%" stopColor={palette.beamColor} stopOpacity="0" />
            </linearGradient>
            <linearGradient id="poster-turf-wash" x1="0%" y1="54%" x2="0%" y2="100%">
              <stop offset="0%" stopColor={palette.turfTopColor} stopOpacity={palette.isDark ? 0.6 : 0.45} />
              <stop offset="100%" stopColor={palette.turfBottomColor} stopOpacity={palette.isDark ? 0.96 : 0.75} />
            </linearGradient>
          </defs>

          <rect x="0" y="0" width="540" height="540" fill="url(#poster-sky-glow)" />
          <rect x="0" y="500" width="540" height="460" fill="url(#poster-turf-wash)" />

          {/* Clean Horizon & Perspective Pitch Lines */}
          <line
            x1="0"
            y1="500"
            x2="540"
            y2="500"
            stroke={palette.horizonLineColor}
            strokeWidth="1.5"
            strokeOpacity={palette.isDark ? 0.25 : 0.18}
          />
          <g
            stroke={palette.pitchLineColor}
            strokeOpacity={palette.isDark ? 0.11 : 0.1}
            strokeWidth="1.5"
            fill="none"
          >
            <line x1="0" y1="560" x2="540" y2="560" />
            <line x1="0" y1="640" x2="540" y2="640" />
            <line x1="270" y1="500" x2="270" y2="960" />
            <ellipse cx="270" cy="640" rx="138" ry="38" />
          </g>

          {/* Subtle Floodlight Beams */}
          <polygon points="0,260 350,450 300,520 0,380" fill="url(#poster-beam-l)" />
          <polygon points="540,260 190,450 240,520 540,380" fill="url(#poster-beam-r)" />
          <rect x="0" y="140" width="270" height="360" fill="url(#poster-flood-left)" />
          <rect x="270" y="140" width="270" height="360" fill="url(#poster-flood-right)" />
        </svg>

        {/* Centered Hero Lockup: App Logo Close Beside Athletic Hero Title */}
        <div
          style={{
            position: 'relative',
            zIndex: 10,
            boxSizing: 'border-box',
            width: '504px',
            margin: '0 auto',
            paddingTop: '20px',
            paddingBottom: '14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '10px',
          }}
        >
          <div
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginRight: '-2px',
            }}
          >
            <AppLogo size={68} usePx variant={palette.id} mode={palette.mode} />
          </div>

          <div
            style={{
              textAlign: 'center',
              fontFamily: "'Barlow Condensed', 'Oswald', 'Arial Narrow', sans-serif",
            }}
          >
            <div
              style={{
                fontSize: selections.length >= 100 ? '36px' : '42px',
                fontWeight: 800,
                fontStyle: 'italic',
                lineHeight: 0.94,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                textShadow: palette.titleShadow,
                whiteSpace: 'nowrap',
              }}
            >
              <span style={{ color: palette.titleMain }}>TODAY&apos;S </span>
              <span style={{ color: palette.accent }}>
                TOP {selections.length}
              </span>
            </div>
            <div
              style={{
                fontSize: '48px',
                fontWeight: 800,
                fontStyle: 'italic',
                lineHeight: 0.92,
                letterSpacing: '0.02em',
                textTransform: 'uppercase',
                color: palette.titleMain,
                marginTop: '3px',
                textShadow: palette.titleShadow,
                whiteSpace: 'nowrap',
              }}
            >
              {selections.length === 1 ? 'PREDICTION' : 'PREDICTIONS'}
            </div>
          </div>
        </div>

        {/* Main Card Stage */}
        <div
          style={{
            position: 'relative',
            zIndex: 10,
            width: '504px',
            margin: '0 auto 18px auto',
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: isCompactSlip ? 'center' : 'flex-start',
          }}
        >
          <div
            style={{
              position: 'relative',
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: '14px',
              border: `1.5px solid ${palette.cardBorder}`,
              background: palette.cardBg,
              boxShadow: palette.cardShadow,
              overflow: 'hidden',
            }}
          >
            {/* Table Column Header Strip */}
            <div
              style={{
                height: '40px',
                boxSizing: 'border-box',
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) 1px 110px 1px 88px',
                alignItems: 'center',
                padding: '0 8px 0 12px',
                background: palette.headerBg,
                borderBottom: `1px solid ${palette.headerBorder}`,
                fontFamily: "'Barlow Condensed', 'Oswald', 'Arial Narrow', sans-serif",
                fontSize: '13.5px',
                fontWeight: 800,
                fontStyle: 'italic',
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
                color: palette.accent,
              }}
            >
              <span style={{ paddingLeft: '32px' }}>FIXTURE &amp; COMPETITION</span>
              <span style={{ width: '1px', height: '16px', background: palette.divider }} />
              <span style={{ textAlign: 'center' }}>PICK</span>
              <span style={{ width: '1px', height: '16px', background: palette.divider }} />
              <span style={{ textAlign: 'center' }}>ODDS</span>
            </div>

            {/* Match Prediction Rows */}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: `${rowGapPx}px`,
                padding: '9px 8px 0 8px',
              }}
            >
              {selections.map((sel, idx) => {
                const shortPick = formatShortPick(sel.marketKey, sel.marketName);
                const pickFontSize =
                  shortPick.length <= 4
                    ? '21px'
                    : shortPick.length <= 8
                    ? '18px'
                    : shortPick.length <= 13
                    ? '15px'
                    : '13px';
                const oddsFontSize = sel.odds >= 100 ? '18px' : '21px';
                const subtitleText =
                  [sel.leagueName, sel.kickOffTime].filter(Boolean).join(' · ') || sel.marketName;

                return (
                  <div
                    key={sel.fixtureId || idx}
                    style={{
                      position: 'relative',
                      boxSizing: 'border-box',
                      height: `${rowHeightPx}px`,
                      borderRadius: '10px',
                      border: `1px solid ${palette.rowBorder}`,
                      background: palette.rowBg,
                      boxShadow: palette.rowShadow,
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) 1px 110px 1px 88px',
                      alignItems: 'center',
                      padding: '0 2px 0 8px',
                      overflow: 'hidden',
                    }}
                  >
                    {/* Column 1: Index Number + Fixture Title + Competition Sub-line */}
                    <div
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        paddingRight: '8px',
                      }}
                    >
                      <span
                        style={{
                          width: '24px',
                          flexShrink: 0,
                          textAlign: 'center',
                          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                          fontSize: idx + 1 >= 10 ? '17px' : '19px',
                          fontWeight: 800,
                          fontStyle: 'italic',
                          lineHeight: 1,
                          color: palette.accent,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {idx + 1}
                      </span>
                      <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                        <div
                          style={{
                            fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                            fontSize: '19px',
                            fontWeight: 700,
                            lineHeight: '22px',
                            color: palette.textPrimary,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            letterSpacing: '0.01em',
                            textShadow: palette.rowTextShadow,
                          }}
                        >
                          {sel.homeTeam} vs {sel.awayTeam}
                        </div>
                        <div
                          style={{
                            marginTop: '2px',
                            fontSize: '12px',
                            fontWeight: 600,
                            lineHeight: '15px',
                            letterSpacing: '0.01em',
                            color: palette.textSecondary,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {subtitleText}
                        </div>
                      </div>
                    </div>

                    {/* Vertical Divider 1 */}
                    <div
                      style={{
                        width: '1px',
                        height: `${Math.max(36, rowHeightPx - 22)}px`,
                        background: palette.divider,
                      }}
                    />

                    {/* Middle PICK Column */}
                    <div
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '0 6px',
                        textAlign: 'center',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                          fontSize: '11px',
                          fontWeight: 800,
                          fontStyle: 'italic',
                          letterSpacing: '0.08em',
                          color: palette.textMuted,
                          textTransform: 'uppercase',
                          lineHeight: 1.05,
                        }}
                      >
                        PICK
                      </span>
                      <span
                        style={{
                          maxWidth: '100%',
                          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                          fontSize: pickFontSize,
                          fontWeight: 800,
                          color: palette.modelPick,
                          lineHeight: 1.08,
                          marginTop: '2px',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {shortPick}
                      </span>
                    </div>

                    {/* Vertical Divider 2 */}
                    <div
                      style={{
                        width: '1px',
                        height: `${Math.max(36, rowHeightPx - 22)}px`,
                        background: palette.divider,
                      }}
                    />

                    {/* Right ODDS Column */}
                    <div
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '0 6px',
                        textAlign: 'center',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                          fontSize: '11px',
                          fontWeight: 800,
                          fontStyle: 'italic',
                          letterSpacing: '0.08em',
                          color: palette.textMuted,
                          textTransform: 'uppercase',
                          lineHeight: 1.05,
                        }}
                      >
                        ODDS
                      </span>
                      <span
                        style={{
                          fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                          fontSize: oddsFontSize,
                          fontWeight: 800,
                          color: palette.accent,
                          lineHeight: 1.08,
                          marginTop: '2px',
                          fontVariantNumeric: 'tabular-nums',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {sel.odds.toFixed(2)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Bottom Summary Strip + Realistic 3D Truncated-Icosahedron Match Ball */}
            <div
              style={{
                position: 'relative',
                boxSizing: 'border-box',
                height: '88px',
                marginTop: '10px',
                borderTop: `1px solid ${palette.headerBorder}`,
                background: palette.footerBg,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 118px 0 18px',
                overflow: 'hidden',
              }}
            >
              {/* Flowing Theme-Matched Accent Ribbons */}
              <svg
                viewBox="0 0 504 88"
                width="504"
                height="88"
                preserveAspectRatio="none"
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  pointerEvents: 'none',
                }}
              >
                <path
                  d="M276 88 C355 58, 420 24, 504 2 L504 88 Z"
                  fill={palette.ribbonSecondary}
                  opacity={palette.isDark ? 0.72 : 0.45}
                />
                <path
                  d="M322 88 C384 58, 438 30, 504 10 L504 24 C448 44, 398 66, 358 88 Z"
                  fill={palette.ribbonPrimary}
                  opacity={palette.isDark ? 0.34 : 0.24}
                />
                <path
                  d="M0 66 C55 32, 118 32, 178 88"
                  stroke={palette.ribbonPrimary}
                  strokeWidth="1.5"
                  strokeOpacity={palette.isDark ? 0.22 : 0.16}
                  fill="none"
                />
              </svg>

              {/* Clean Accumulator Summary Metrics (No Stake or Payout) */}
              <div
                style={{
                  position: 'relative',
                  zIndex: 5,
                  minWidth: 0,
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '18px',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                <div style={{ minWidth: 0, flexShrink: 0 }}>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', 'Arial Narrow', sans-serif",
                      fontSize: '12px',
                      color: palette.textMuted,
                      fontWeight: 800,
                      fontStyle: 'italic',
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      display: 'block',
                    }}
                  >
                    TOTAL ODDS
                  </span>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                      fontSize: '27px',
                      fontWeight: 800,
                      color: palette.accent,
                      lineHeight: 1.05,
                      whiteSpace: 'nowrap',
                      display: 'block',
                      marginTop: '1px',
                    }}
                  >
                    {totalOdds.toFixed(2)}x
                  </span>
                </div>

                <div style={{ width: '1px', height: '32px', flexShrink: 0, background: palette.divider }} />

                <div style={{ minWidth: 0, flexShrink: 0 }}>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', 'Arial Narrow', sans-serif",
                      fontSize: '12px',
                      color: palette.textMuted,
                      fontWeight: 800,
                      fontStyle: 'italic',
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      display: 'block',
                    }}
                  >
                    SELECTIONS
                  </span>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                      fontSize: '22px',
                      fontWeight: 800,
                      color: palette.textPrimary,
                      lineHeight: 1.08,
                      whiteSpace: 'nowrap',
                      display: 'block',
                      marginTop: '2px',
                    }}
                  >
                    {selections.length} {selections.length === 1 ? 'MATCH' : 'MATCHES'}
                  </span>
                </div>

                <div style={{ width: '1px', height: '32px', flexShrink: 0, background: palette.divider }} />

                <div style={{ minWidth: 0, flex: 1, overflow: 'hidden' }}>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', 'Arial Narrow', sans-serif",
                      fontSize: '12px',
                      color: palette.textMuted,
                      fontWeight: 800,
                      fontStyle: 'italic',
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      display: 'block',
                    }}
                  >
                    DATE
                  </span>
                  <span
                    style={{
                      fontFamily: "'Barlow Condensed', 'Oswald', sans-serif",
                      fontSize: '19px',
                      fontWeight: 700,
                      color: palette.textSecondary,
                      lineHeight: 1.12,
                      whiteSpace: 'nowrap',
                      display: 'block',
                      marginTop: '3px',
                      letterSpacing: '0.03em',
                    }}
                  >
                    {dateLabel}
                  </span>
                </div>
              </div>

              {/* 3D Geodesic Truncated-Icosahedron Match Ball at Bottom-Right */}
              <svg
                width="104"
                height="104"
                viewBox="0 0 120 120"
                style={{
                  position: 'absolute',
                  right: '10px',
                  bottom: '-12px',
                  zIndex: 6,
                  pointerEvents: 'none',
                }}
              >
                <defs>
                  <clipPath id="poster-matchball-clip">
                    <circle cx="60" cy="56" r="46" />
                  </clipPath>

                  {/* Soft Specular Studio Sheen Across Sphere */}
                  <radialGradient id="ball-specular-sheen" cx="35%" cy="28%" r="46%">
                    <stop offset="0%" stopColor="#ffffff" stopOpacity="0.46" />
                    <stop offset="45%" stopColor="#ffffff" stopOpacity="0.14" />
                    <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
                  </radialGradient>

                  {/* Spherical Horizon Vignette & Ambient Occlusion */}
                  <radialGradient id="ball-sphere-vignette" cx="46%" cy="44%" r="54%">
                    <stop offset="58%" stopColor="#000000" stopOpacity="0" />
                    <stop offset="86%" stopColor="#020617" stopOpacity="0.28" />
                    <stop offset="100%" stopColor="#020617" stopOpacity="0.62" />
                  </radialGradient>

                  {/* Ground Contact Shadow */}
                  <radialGradient id="ball-ground-shadow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#000000" stopOpacity={palette.ballShadowOpacity} />
                    <stop offset="65%" stopColor="#000000" stopOpacity={palette.ballShadowOpacity * 0.35} />
                    <stop offset="100%" stopColor="#000000" stopOpacity="0" />
                  </radialGradient>
                </defs>

                {/* Ground Contact Shadow */}
                <ellipse cx="60" cy="102" rx="40" ry="7.5" fill="url(#ball-ground-shadow)" />

                {/* True 3D Projected Pentagonal & Hexagonal Facets Clipped to Sphere */}
                <g clipPath="url(#poster-matchball-clip)">
                  <circle cx="60" cy="56" r="46" fill="#334155" />

                  {BALL_FACETS.map((facet, idx) => (
                    <path
                      key={idx}
                      d={facet.path}
                      fill={facet.fill}
                      stroke={facet.seamColor}
                      strokeWidth={facet.isPentagon ? 1.5 : 1.15}
                      strokeLinejoin="round"
                    />
                  ))}

                  {/* Spherical Vignette & Studio Keylight Highlight */}
                  <circle cx="60" cy="56" r="46" fill="url(#ball-sphere-vignette)" />
                  <circle cx="60" cy="56" r="46" fill="url(#ball-specular-sheen)" />

                  {/* Subtle Theme Rim Bounce Light Along Bottom-Right Arc */}
                  <path
                    d="M78,96 A44,44 0 0 0 103,64"
                    fill="none"
                    stroke={palette.accent}
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeOpacity="0.6"
                  />
                </g>

                {/* Crisp Outer Ball Edge Ring */}
                <circle
                  cx="60"
                  cy="56"
                  r="45.8"
                  fill="none"
                  stroke={palette.isDark ? 'rgba(255,255,255,0.24)' : 'rgba(15,23,42,0.34)'}
                  strokeWidth="1.2"
                />
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

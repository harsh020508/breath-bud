# BreathBud — Design System (Stitch source of truth)

> Status: local authoring. Stitch MCP is **not** configured in this workspace, so this
> file was synthesised from `stitch-extract-design-md` + `taste-design` guidance and the
> shipped palette in `web/src/styles.css`. It is the single source of truth for the
> Stage 6 Compose theme (`android/app/src/main/kotlin/com/breathbud/app/ui/theme/`).
> When Stitch MCP is connected, `upload-to-stitch` this file verbatim and re-generate
> screens from it; do not hand-edit screens outside this system.

## 1. Atmosphere

**"Night ward instrument."** A dark, quiet, high-contrast instrument that a frightened
family leaves running for eight hours in a dark bedroom. It reads as a piece of medical
equipment, not a wellness app: black field, one warm signal color, monospaced numbers,
zero decoration that does not carry information.

- Density: **7 / 10** — engineering dashboard is cockpit-tight; the night clock is **2 / 10**.
- Variance: **5 / 10** — asymmetric dashboards, but the night clock is deliberately centred
  and calm, because the user is half asleep and must find one button in the dark.
- Motion: **4 / 10** — restrained. Only signal motion: a breathing pulse, a scrolling
  waterfall, an escalating siren ring. Nothing moves for decoration.

Emotional target: *"someone competent is watching."* Never playful, never gamified.

## 2. Color

Two surfaces, one accent, three semantic signals, and exactly one hard exception.

| Token | Descriptive name | Hex | Role |
| --- | --- | --- | --- |
| `bg` | Night field | `#000000` | OLED night clock + chart canvases only (see exception) |
| `surface` | Instrument case | `#0A0A0B` | Cards, panels, metric tiles |
| `surfaceRaised` | Raised plate | `#101013` | Inputs, secondary buttons, nested panels |
| `line` | Hairline | `#1D1D22` | 1 dp borders/dividers; the only structural depth cue |
| `text` | Readout white | `#ECECEF` | Primary text |
| `muted` | Engraved grey | `#8B8B94` | Labels, units, secondary copy |
| `accent` | Vital cyan | `#22D3EE` | The single accent: focus, active step, passive meters, primary CTA |
| `signalRed` | Alarm red | `#FF3524` | Escalation, night clock digits, apnea |
| `signalRedDim` | Ember | `#6B0D07` | Red on red (units inside red readouts) |
| `signalGreen` | Stable green | `#4ADE80` | MONITORING, healthy SQI, acknowledged |
| `signalAmber` | Caution amber | `#FBBF24` | Demo badge, MOTION_PAUSE, STALE link, warnings |

**Rule — pure black exception.** `taste-design` bans `#000000`; the PRD's Stage 3/6 night
clock requires true black because it is an OLED power and sleep-cycle requirement (an
always-on display for 8 h). Pure black is therefore allowed **only** for the night clock
screen and chart canvases. Every other surface uses `surface` / `surfaceRaised`.

**Rule — one accent.** Cyan is the only decorative accent. Red, green and amber are
*status*, never decoration. There is no gradient, no second accent, no purple, no neon.

**Contrast.** Text on `surface` ≥ 12:1; `muted` on `surface` ≥ 5.4:1; cyan on black 9.9:1.
Never place `muted` on `signalRed`.

## 3. Typography

System faces only. An Android app cannot ship a licensable display face and must render
instantly at 3 a.m. on a cheap phone; "distinctive" here comes from weight and tracking,
not from a novelty family.

- **Display / numerals:** `Roboto` (Android default) weight 300, tracking `-0.02em`,
  tabular figures (`font-variant-numeric: tabular-nums`). Clock 64–132 sp via `clamp`.
- **Headings:** `Roboto` 600. Section titles are 12–13 sp, uppercase, `+0.09em` tracking,
  color `muted`. This is the "engraved panel label" of the instrument.
- **Body:** `Roboto` 400, 14–16 sp, line-height 1.45, max 65 characters.
- **All numbers are monospaced figures** (`Roboto Mono` for the dashboard readouts,
  `tabular-nums` everywhere else) so digits do not jitter at 25 Hz.
- **Scale:** 11 (micro label) · 12 (badge) · 13 (unit/helper) · 14 (body) · 16 (body-lg) ·
  18 (screen title) · 22 (metric) · 46 (BPM) · 64–132 (clock).
- **Banned:** Inter, any generic serif, any rounded/pixel display face, gradient text.

## 4. Shape, depth, spacing

- **Radius:** 10 (input), 12 (button, chart), 14 (metric tile), 18 (card, modal), 22 (the
  big "I'm okay" button), 999 (badge pill).
- **Depth:** none. Depth is a hairline `line` border plus a 1 dp inset on escalated cards.
  No drop shadows, no glows, no glassmorphism, no elevation tint.
- **Spacing scale:** 2 · 4 · 6 · 8 · 10 · 12 · 14 · 16 · 18 · 22 · 28 · 48.
  Screen padding 20 dp; card padding 18 dp; gap between cards 16 dp.
- **Grid:** night clock = single centred column, `fillMaxSize`, safe-area insets, clock
  visually centred with the action button pinned to the bottom third. Dashboard =
  `LazyVerticalGrid` of 1–3 columns by width, metric tiles `minmax(120 dp)`.
- **Touch targets:** ≥ 48 dp; the ack button ≥ 96 dp tall.

## 5. Components

- **Primary button** — filled `accent`, text `#001B1F`, weight 700, height 56 dp, radius 12.
  Press: alpha 0.9 + 1 dp translateY. No ripple beyond Material default.
- **Secondary / ghost** — `surfaceRaised` fill or transparent, 1 dp `line`, text `text`,
  height 48 dp. Used for everything that is not "start monitoring".
- **Ack button ("I'm okay")** — full width, 96 dp, radius 22, background `#14090A`,
  border `#3A1113`, text `#FFB9B3` 22 sp/700. When acknowledged: border `signalGreen`,
  text `signalGreen`, label "Acknowledged".
- **Card** — `surface`, 1 dp `line`, radius 18, padding 18, 14 dp vertical gap. Title is a
  12 sp uppercase `muted` label. Cards only where a group is a real unit; dividers
  (`line`) replace cards in the dense diagnostic list.
- **Metric tile** — `surface`, radius 14, 11 sp uppercase `muted` key, 22 sp value with a
  12 sp `muted` unit suffix.
- **Badge pill** — 999 radius, 1 dp `currentColor` border, 11 sp, `+0.08em`, uppercase.
  Variants: `DEMO` amber, state cyan, `LIVE` green, `STALE` amber, `OFFLINE` red.
- **Toggle** — 52×30 dp pill, track `#232329`, 22 dp thumb `#6B6B75`; on: track
  `rgba(34,211,238,0.18)`, border `rgba(34,211,238,0.6)`, thumb cyan. 150 ms ease.
- **Segmented control** — 3 equal cells, active: cyan border + cyan text + 8 % cyan fill.
- **Input** — label above (`muted` 12 sp uppercase), field `#050506`, 1 dp `line`,
  radius 10, focus ring `rgba(34,211,238,0.45)` 2 dp.
- **Progress** — 8 dp track `#1A1A1F`, bar `linear-gradient(90deg, cyan, green)`,
  width transitions 200 ms linear. Cold-start calibration only.
- **Waterfall** — black canvas, 35–150 cm axis, `magma`-style ramp anchored on cyan at low
  magnitude → amber → red at saturation. 35 cm = left edge, 150 cm = right edge.
- **Waveform** — black canvas, 1 dp `line` frame, `signalRed` 1.5 dp trace, mm gridlines at
  `muted` 8 % alpha.
- **Passive meter** — 6 dp bar on `surfaceRaised`, fill cyan; `hot` (> 0.6) amber.
- **Empty state** — a composed instrument frame: label "NO SESSION", one line of muted
  guidance, one secondary button. Never an illustration.
- **Error / warning** — inline banner, 12 dp radius, `signalRed` or `signalAmber` border at
  50 % alpha with a 10 % fill. Body text 14 sp, line-height 1.45. Never a dialog for a
  recoverable fault.
- **Loading** — skeleton blocks at final dimensions, never a spinner.

## 6. Screen contracts

1. **Onboarding** — profile (age band, CPAP, hearing aid, white-noise), pairing code +
   optional caregiver phone, OEM battery-killer deep link, "Place phone 40–100 cm away",
   consent copy that states audio is never stored. One primary CTA per step.
2. **Calibration** — 3 s sweep, live SNR bar, LBT band, Oboe input-preset badge; ends with
   a pass/fail verdict and an explicit "Recalibrate" ghost button.
3. **Night clock** — true black, red 64–132 sp clock, SQI dot (green/amber/red, 12 dp glow),
   BPM line, one line of state, full-width ack button, two ghost footer buttons
   (Dashboard, Pause). Landscape supported; no scrolling.
4. **Dashboard** — header with state badge + session id, metric row, waterfall,
   waveform + Hilbert ΔΦ, diagnostic grid (BPM, SQI, `r`, `k0`, locked range, Oboe preset,
   tier), passive panel (gasp/cough/wheeze/snore/CPAP/OSA), event log, and a permanent
   footer line: **"0 bytes audio saved"**.
5. **Report** — one A4 page: header, BPM trend sparkline, event-count table, SQI average,
   footer disclaimer, Share button (FileProvider).

## 7. Motion

- Springs: stiffness 100, damping 20 for anything entering; opacity+scale only.
- The only perpetual animations: the SQI dot pulse (2 s, only when degraded), the
  waterfall scroll, and the escalation ring (1.2 s when tier ≥ 1).
- Escalation Tier 2 adds a red 2 dp inset ring that pulses at 1 Hz — motion carries the
  alarm, not color alone.
- Respect `Settings.Global.ANIMATOR_DURATION_SCALE == 0` (reduce motion ⇒ no pulses, no
  scale; state changes are instant).
- Never animate layout (`width`, `height`, `top`). Never animate on the audio callback.

## 8. Accessibility

- Every status has a text label, never color alone.
- Content descriptions: "Signal quality 91 percent, stable", "Breathing 14 per minute".
- Minimum 48 dp targets; the ack button is reachable one-handed at the bottom.
- `TalkBack` order: state → clock → BPM → ack → footer.
- Night clock uses `semantics { liveRegion = Polite }` only for state changes, so the
  screen reader does not read a 25 Hz BPM stream.

## 9. Anti-patterns (never do)

No emojis. No Inter. No generic serifs. No purple/blue neon, no gradient text, no glow.
No second accent. No cards-on-cards. No 3-equal-card feature row. No hero imagery, no
illustrations, no mascots, no stock photography. No fake metrics or invented percentages in
marketing copy. No "Elevate / Seamless / Next-Gen" language. No scroll hints. No animation
without meaning. No pure black outside the night clock and canvases. No audio, waveform
sample, or microphone feature ever rendered into a filename, log line, preference, or
analytics event. No claim of diagnosis, treatment, or emergency response.

## 10. Compose token mapping (implementation contract)

```
Bg            #000000   Surface        #0A0A0B   SurfaceRaised #101013
Line          #1D1D22   Text           #ECECEF   Muted         #8B8B94
Accent        #22D3EE   SignalRed      #FF3524   SignalRedDim  #6B0D07
SignalGreen   #4ADE80   SignalAmber    #FBBF24

Material 3 scheme: darkColorScheme(
  primary = Accent, onPrimary = #001B1F, primaryContainer = #0B2A30, onPrimaryContainer = Accent,
  secondary = SignalGreen, tertiary = SignalAmber,
  background = Bg, onBackground = Text, surface = Surface, onSurface = Text,
  surfaceVariant = SurfaceRaised, onSurfaceVariant = Muted, outline = Line,
  error = SignalRed, onError = #1A0400)
Typography: Roboto 300 display / 600 title / 400 body, tabular figures, uppercase 12 sp
labels at +0.09em. Shapes: 10/12/14/18/22 dp per §4.
```

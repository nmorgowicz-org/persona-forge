import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { getPref, setPref } from '../lib/uiPreferences'
import {
  AlertTriangle,
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  FoldHorizontal,
  GitFork,
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  Radio,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Shuffle,
  Undo2,
  Wand2,
  RefreshCcw,
  LayoutGrid,
  Rows,
  Columns2,
  Columns3,
  Folder,
  FolderPlus,
} from 'lucide-react'
import {
  activateVoiceForApi,
  warmVoice,
  analyzeVoiceReference,
  applyVoiceReferenceRegionEdits,
  deleteOmniVoiceSegment,
  deleteVoice,
  duplicateVoice,
  getVoice,
  listOmniVoiceSegments,
  listVoices,
  normalizeVoiceReference,
  setDefaultVoiceVariant,
  trimVoiceReferenceSilence,
  transcribeVoiceReference,
  updateVoiceSampleText,
  undoVoiceReferenceEdit,
  listProjects,
  createProject,
  setVoiceProject,
  setSegmentProject,
  type SegmentMeta,
  type StitchPlanRegionEdit,
  type VoiceMeta,
  type Project,
} from '@/lib/api'
import { hasChipSelections, type ChipSelections } from '@/lib/voiceDesignChips'
import { MiniAudioDeck } from '@/components/audio/MiniAudioDeck'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { createStitchClipFromSegment } from '@/lib/stitchClips'
import { useAppStore, type StitchPlanClip, type StitchPlanDsp } from '@/store'
import { VariantCompare } from '@/components/VariantCompare'
import { cn } from '@/lib/utils'
import { InfoIcon } from '@/components/InfoIcon'
import { Badge } from '@/components/ui/badge'
import { PageHeader } from '@/components/ui/page-header'
import { RegionEditor } from '@/components/waveform/RegionEditor'
import { AlignmentCompare } from '@/components/waveform/AlignmentCompare'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { BuiltInVoicesTab } from '@/components/voices/BuiltInVoicesTab'
import { CompareTab } from '@/components/voices/CompareTab'
import { VoiceEnginesRow } from '@/components/voices/VoiceEnginesRow'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useProsodyEditor } from '@/components/prosody/useProsodyEditor'
import { ProsodyControls } from '@/components/prosody/ProsodyControls'
import { ProsodyVariantsList } from '@/components/prosody/ProsodyVariantsList'
import { useReducedMotionSafe } from '@/lib/motion'

// Radix Select forbids an empty-string item value, so "Ungrouped" needs a placeholder token
// that gets translated back to a null project_id at the call site.
const UNGROUPED_VALUE = '__ungrouped__'

const MOUNTED_REF_SOURCE = 'mounted_ref_audio' as const

interface TriageInfo {
  mode?: string | null
  coverage?: number | null
  boundaries_expected?: number | null
  gaps_detected?: number | null
  reasons?: string[] | null
  median_gap_ms?: number | null
  speech_rate_cv?: number | null
  snr_db?: number | null
}

interface VoiceReferenceMetrics {
  duration_seconds?: number | null
  sample_rate?: number | null
  lufs_integrated?: number | null
  peak_dbfs?: number | null
  true_peak_dbtp?: number | null
  true_peak_dbfs?: number | null
  rms_dbfs?: number | null
  speech_rate_proxy?: number | null
  words_per_second?: number | null
  pause_count?: number | null
  pause_total_seconds?: number | null
  pause_ratio?: number | null
  median_pause_ms?: number | null
  longest_pause_ms?: number | null
  pause_intervals?: [number, number][] | null
  triage?: TriageInfo | null
}

type VoiceWithReferenceMeta = VoiceMeta & {
  metrics?: VoiceReferenceMetrics | null
  source_model?: string | null
  source_prompt?: string | null
  source_generation_params?: Record<string, unknown> | null
  source_use_case?: string | null
  use_case?: string | null
  use_cases?: string[] | null
  duplicated_from?: string | null
}


function isMountedRef(voice: VoiceMeta): boolean {
  return (voice as VoiceMeta & { source?: string }).source === MOUNTED_REF_SOURCE
}


// needs_review is set from the audio quality gate (quality_warnings) for regular saves and
// from ASR severity for the mounted reference voice -- keep the transcript badge scoped to
// ASR only so a clipping/SNR warning doesn't get mislabeled as "review the transcript".
function voiceTranscriptNeedsReview(voice: VoiceMeta): boolean {
  const severity = voice.asr?.severity
  return Boolean(
    severity === 'warn' || severity === 'fail' || severity === 'no_speech' || severity === 'error',
  )
}


function isClippingWarning(warning: string): boolean {
  return /clipping/i.test(warning)
}

function isTooLongWarning(warning: string): boolean {
  return /too long/i.test(warning)
}

// Only clipping (fixable by re-normalizing peak/loudness) and excess duration (often
// trailing/leading silence, fixable by trimming) have an automatic remedy today. Low SNR
// and "too short" require a fresh recording, so no fix action is offered for those.
function getFixableQualityWarnings(
  voice: VoiceMeta,
): { warning: string; action: 'normalize' | 'trim' }[] {
  const warnings = voice.quality_warnings ?? []
  const fixable: { warning: string; action: 'normalize' | 'trim' }[] = []
  const clipping = warnings.find(isClippingWarning)
  if (clipping) fixable.push({ warning: clipping, action: 'normalize' })
  const tooLong = warnings.find(isTooLongWarning)
  if (tooLong) fixable.push({ warning: tooLong, action: 'trim' })
  return fixable
}


function QualityGatePanel({
  voice,
  busy,
  onNormalize,
  onTrimSilence,
  onFixAll,
}: {
  voice: VoiceMeta
  busy: boolean
  onNormalize: () => void
  onTrimSilence: () => void
  onFixAll: () => void
}) {
  const [isAdvanced, setIsAdvanced] = useState(false)
  const warnings = voice.quality_warnings ?? []
  if (warnings.length === 0) return null
  const score = voice.quality_score
  const scoreColor =
    score === undefined
      ? 'text-muted-foreground'
      : score >= 80
        ? 'text-success'
        : score >= 50
          ? 'text-warning'
          : 'text-destructive'
  const fixable = getFixableQualityWarnings(voice)

  return (
    <div className="rounded border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="flex items-center gap-1 font-semibold uppercase tracking-wide text-[10px]">
          <AlertTriangle className="size-3" />
          Reference quality
        </p>
        <div className="flex items-center gap-2">
          {score !== undefined && (
            <span className={cn('font-mono text-[11px]', scoreColor)}>{Math.round(score)}/100</span>
          )}
          <button
            onClick={() => setIsAdvanced(!isAdvanced)}
            className="text-[10px] opacity-60 hover:opacity-100 underline underline-offset-2"
          >
            {isAdvanced ? 'Simple' : 'Advanced'}
          </button>
        </div>
      </div>
      <ul className="list-disc space-y-0.5 pl-4">
        {warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
      {fixable.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {!isAdvanced ? (
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 border-warning/40 bg-transparent text-warning hover:bg-warning/20"
              disabled={busy}
              onClick={onFixAll}
            >
              <Wand2 className="size-3.5" />
              Auto-fix: {fixable.length > 1 ? 'Trim & Normalize' : fixable[0].action === 'normalize' ? 'Normalize loudness' : 'Trim silence'}
            </Button>
          ) : (
            <>
              {fixable.some(f => f.action === 'normalize') && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 border-warning/40 bg-transparent text-warning hover:bg-warning/20"
                  disabled={busy}
                  onClick={onNormalize}
                >
                  <Wand2 className="size-3.5" />
                  Normalize
                </Button>
              )}
              {fixable.some(f => f.action === 'trim') && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 border-warning/40 bg-transparent text-warning hover:bg-warning/20"
                  disabled={busy}
                  onClick={onTrimSilence}
                >
                  <Scissors className="size-3.5" />
                  Trim
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}


function voiceTranscriptSource(voice: VoiceMeta): string {
  if (voice.sample_text_source === 'whisper') return 'Whisper draft'
  if (voice.sample_text_source === 'env') return 'Startup override'
  if (voice.sample_text_source === 'user') return 'User edited'
  return 'Transcript'
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function formatNumber(value: unknown, digits = 1, suffix = ''): string {
  const numeric = finiteNumber(value)
  if (numeric === null) return '--'
  return `${numeric.toFixed(digits)}${suffix}`
}

function formatPercent(value: unknown): string {
  const numeric = finiteNumber(value)
  if (numeric === null) return '--'
  return `${Math.round(numeric * 100)}%`
}

function formatDuration(value: unknown): string {
  const numeric = finiteNumber(value)
  if (numeric === null) return '--'
  if (numeric < 60) return `${numeric.toFixed(1)}s`
  const minutes = Math.floor(numeric / 60)
  const seconds = Math.round(numeric % 60)
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

function labelFromToken(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

function sourceLabel(source: string | null | undefined): string | null {
  if (!source) return null
  const normalized = source.toLowerCase()
  if (normalized === MOUNTED_REF_SOURCE) return 'Mounted reference'
  if (normalized.includes('omnivoice')) return 'OmniVoice'
  if (normalized.includes('voice_design')) return 'VoiceDesign'
  if (normalized.includes('qwen')) return 'Qwen'
  if (normalized.includes('pocket')) return 'Pocket'
  if (normalized.includes('upload')) return 'Upload'
  if (normalized.includes('external')) return 'External'
  return labelFromToken(source)
}

function getVoiceMetrics(voice: VoiceMeta): VoiceReferenceMetrics | null {
  const metrics = (voice as VoiceWithReferenceMeta).metrics
  if (!metrics) return null
  return Object.values(metrics).some((value) => finiteNumber(value) !== null) ? metrics : null
}

function getSpeechRate(metrics: VoiceReferenceMetrics): number | null {
  return finiteNumber(metrics.words_per_second) ?? finiteNumber(metrics.speech_rate_proxy)
}

function getTruePeak(metrics: VoiceReferenceMetrics): number | null {
  return finiteNumber(metrics.true_peak_dbtp) ?? finiteNumber(metrics.true_peak_dbfs)
}

function getUseCaseBadges(voice: VoiceMeta): string[] {
  const v = voice as VoiceWithReferenceMeta
  const params = v.source_generation_params ?? {}
  const raw = [
    v.variant_name,
    v.variant_kind,
    v.source_use_case,
    v.use_case,
    ...(Array.isArray(v.use_cases) ? v.use_cases : []),
    typeof params.use_case === 'string' ? params.use_case : null,
    typeof params.delivery_variant === 'string' ? params.delivery_variant : null,
    typeof params.style_preset === 'string' ? params.style_preset : null,
  ]

  const seen = new Set<string>()
  return raw
    .filter((value): value is string => Boolean(value && value.trim()))
    .map(labelFromToken)
    .filter((label) => {
      const key = label.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 3)
}

function getSourceBadges(voice: VoiceMeta): string[] {
  const v = voice as VoiceWithReferenceMeta
  const labels = [
    sourceLabel(v.source),
    sourceLabel(v.source_model ?? undefined),
    isMountedRef(voice) ? 'Mounted reference' : null,
    voice.auto_fixed ? 'Auto peak-limited' : null,
    v.duplicated_from ? `Forked from ${v.duplicated_from}` : null,
  ].filter((value): value is string => Boolean(value))

  const seen = new Set<string>()
  return labels.filter((label) => {
    const key = label.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function metricLevel(value: number | null, min: number, max: number): number {
  if (value === null || max <= min) return 0
  return Math.min(1, Math.max(0, (value - min) / (max - min)))
}

function VoiceSourceBadges({ voice }: { voice: VoiceMeta }) {

  const sourceBadges = getSourceBadges(voice)
  const useCaseBadges = getUseCaseBadges(voice)

  if (sourceBadges.length === 0 && useCaseBadges.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {sourceBadges.map((label) => (
        <span
          key={`source-${label}`}
          className="inline-flex items-center rounded-full border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-cyan-300"
        >
          {label}
        </span>
      ))}
      {useCaseBadges.map((label) => (
        <span
          key={`use-${label}`}
          className="inline-flex items-center rounded-full border border-success/30 bg-success/10 px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-success"
        >
          {label}
        </span>
      ))}
    </div>
  )
}

function FingerprintBar({
  label,
  value,
  title,
  className,
}: {
  label: string
  value: number
  title: string
  className?: string
}) {
  return (
    <div className="flex min-w-0 items-center gap-1" title={title}>
      <span className="w-10 shrink-0 text-[9px] uppercase tracking-wide text-muted-foreground/70">
        {label}
      </span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted/70">
        <div
          className={cn('h-full rounded-full', className)}
          style={{ width: `${Math.round(value * 100)}%` }}
        />
      </div>
    </div>
  )
}

// Phase 1 triage verdict. PRECISE means the clip reads as blended (a sentence
// boundary lacks an audible gap) and should escalate to forced alignment once it
// ships (Phase 2); NATURAL keeps today's fast energy path. Reasons drive the
// explainability tooltip the plan requires (§5.6).
function TriageBadge({ triage }: { triage?: TriageInfo | null }) {
  if (!triage || !triage.mode) return null
  const precise = triage.mode === 'precise'
  const reasons = (triage.reasons ?? []).filter(Boolean)
  const title = reasons.length ? reasons.join('\n') : undefined
  return (
    <Badge
      variant={precise ? 'destructive' : 'outline'}
      className="h-4 px-1.5 text-[9px] font-medium"
      title={title}
    >
      {precise ? 'Blended · align' : 'Clean · natural'}
    </Badge>
  )
}

function VoiceFingerprint({ metrics }: { metrics: VoiceReferenceMetrics }) {
  const speechRate = getSpeechRate(metrics)
  const pauseRatio = finiteNumber(metrics.pause_ratio)
  const lufs = finiteNumber(metrics.lufs_integrated)
  const peak = finiteNumber(metrics.peak_dbfs)

  return (
    <div
      className="grid gap-1"
      aria-label={[
        `Speech rate ${formatNumber(speechRate, 2)} words per second`,
        `Pause ratio ${formatPercent(pauseRatio)}`,
        `Loudness ${formatNumber(lufs, 1, ' LUFS')}`,
        `Peak ${formatNumber(peak, 1, ' dBFS')}`,
      ].join(', ')}
    >
      <FingerprintBar
        label="Pace"
        value={metricLevel(speechRate, 1, 4)}
        title="Speech rate from reference analysis"
        className="bg-gradient-to-r from-cyan-500 to-sky-300"
      />
      <FingerprintBar
        label="Pause"
        value={metricLevel(pauseRatio, 0, 0.45)}
        title="Share of the reference detected as pauses"
        className="bg-gradient-to-r from-warning to-warning"
      />
      <FingerprintBar
        label="LUFS"
        value={metricLevel(lufs, -34, -14)}
        title="Integrated loudness; farther right is louder"
        className="bg-gradient-to-r from-fuchsia-500 to-pink-300"
      />
      <FingerprintBar
        label="Peak"
        value={metricLevel(peak, -18, 0)}
        title="Peak level; farther right is closer to digital maximum"
        className="bg-gradient-to-r from-success to-lime-300"
      />
    </div>
  )
}

function VoiceMetricChip({
  label,
  value,
  previewValue,
  delta,
  help,
}: {
  label: string
  value: string
  previewValue?: string
  delta?: { value: string; isPositive: boolean } | null
  help?: string
}) {
  return (
    <div className="min-w-0 rounded-md border border-border/60 bg-background/50 px-2 py-1">
      <div className="flex items-center justify-between text-[9px] font-semibold uppercase tracking-wide text-muted-foreground">
        <div className="flex items-center gap-1">
          {label}
          {help && <InfoIcon text={help} className="size-3" />}
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 mt-1">
        <span className="truncate font-mono text-[10px] tabular-nums text-muted-foreground/60">{value}</span>
        <div className="flex items-center gap-2">
          {delta && (
            <span className={cn('font-mono text-[10px] font-medium', delta.isPositive ? 'text-success' : 'text-destructive')}>
              {delta.value}
            </span>
          )}
          {previewValue && (
            <span className="truncate font-mono text-[11px] font-bold text-foreground">{previewValue}</span>
          )}
        </div>
      </div>
    </div>
  )
}

function VoiceMetricsPanel({ metrics, busy, onAnalyze, expanded, onToggle, previewMetrics, layoutMode }: { metrics: VoiceReferenceMetrics | null; busy: boolean; onAnalyze: () => void; expanded: boolean; onToggle: () => void; previewMetrics: VoiceReferenceMetrics | null; layoutMode: string }) {
  if (!metrics) return (
    <div className="flex items-center justify-between gap-3 rounded-control border border-dashed border-border/60 bg-muted/10 p-3">
      <div><p className="text-xs font-medium">Reference analysis unavailable</p><p className="text-[10px] text-muted-foreground">Analyze this saved WAV to add duration, pacing, pause, loudness, and peak data.</p></div>
      <Button size="sm" variant="outline" disabled={busy} onClick={onAnalyze}>Analyze reference</Button>
    </div>
  )

  const speechRate = getSpeechRate(metrics)
  const pauseCount = finiteNumber(metrics.pause_count)
  const truePeak = getTruePeak(metrics)

  const getDelta = (ref: number | null | undefined, prev: number | null | undefined, unit = '', digits = 2, inverse = false) => {
    if (ref === null || ref === undefined || prev === null || prev === undefined) return null
    const diff = prev - ref
    if (diff === 0) return null
    const sign = diff > 0 ? '+' : ''
    const isPositive = inverse ? diff < 0 : diff > 0
    return { value: `${sign}${diff.toFixed(digits)}${unit}`, isPositive }
  }

  const deltas = previewMetrics ? {
    duration: getDelta(metrics.duration_seconds, previewMetrics.duration_seconds, 's', 2),
    rate: getDelta(metrics.speech_rate_proxy ?? metrics.words_per_second, previewMetrics.speech_rate_proxy ?? previewMetrics.words_per_second, ' w/s', 2),
    pause: getDelta(metrics.pause_ratio, previewMetrics.pause_ratio, '%', 1, true),
    lufs: getDelta(metrics.lufs_integrated, previewMetrics.lufs_integrated, ' LUFS', 1),
    peak: getDelta(metrics.peak_dbfs, previewMetrics.peak_dbfs, ' dBFS', 1),
  } : null

  const pVals = previewMetrics ? {
    duration: formatDuration(previewMetrics.duration_seconds),
    rate: `${formatNumber(previewMetrics.speech_rate_proxy ?? previewMetrics.words_per_second, 2)} w/s`,
    pause: `${formatPercent(previewMetrics.pause_ratio)} (${formatNumber(previewMetrics.pause_count, 0)} gaps)`,
    lufs: formatNumber(previewMetrics.lufs_integrated, 1, ' LUFS'),
    peak: formatNumber(previewMetrics.peak_dbfs, 1, ' dBFS'),
  } : null


  return (
    <div className="border-y border-border/60 py-2">
      <button type="button" className="flex w-full items-center justify-between gap-3 text-left" onClick={onToggle} aria-expanded={expanded}>
        <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
          {formatDuration(metrics.duration_seconds)} · {formatNumber(speechRate, 2)} w/s · {formatPercent(metrics.pause_ratio)} pauses · {formatNumber(metrics.lufs_integrated, 1, ' LUFS')} · {formatNumber(metrics.peak_dbfs, 1, ' dBFS')}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-foreground">Audio analysis <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} /></span>
      </button>
      {expanded && <div className="mt-3 rounded-control bg-muted/20 p-2">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            Reference fingerprint
          </p>
          <InfoIcon
            text="Measured from the saved reference clip. These values describe the voice asset, not a live generation."
            className="size-3.5"
          />
          <TriageBadge triage={metrics.triage} />
        </div>
        {finiteNumber(metrics.sample_rate) !== null && (
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {formatNumber(metrics.sample_rate, 0, ' Hz')}
          </span>
        )}
      </div>

        <div className={cn(
          "grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]",
          layoutMode === 'list' && "grid-cols-1",
          layoutMode === 'grid-3' && "max-w-sm mx-auto"
        )}>
          <div className="grid grid-cols-2 gap-1.5">
            <VoiceMetricChip label="Duration" value={formatDuration(metrics.duration_seconds)} delta={deltas?.duration} previewValue={pVals?.duration} />
            <VoiceMetricChip
              label="Speech rate"
              value={`${formatNumber(speechRate, 2)} w/s`}
              delta={deltas?.rate}
              previewValue={pVals?.rate}
              help="Approximate words per second from transcript-aware analysis when available."
            />
            <VoiceMetricChip
              label="Pause"
              value={`${formatPercent(metrics.pause_ratio)} (${formatNumber(pauseCount, 0)} gaps)`}
              delta={deltas?.pause}
              previewValue={pVals?.pause}
              help="How much of the reference is silence or low-energy gaps, plus detected pause count."
            />
            <VoiceMetricChip
              label="LUFS"
              value={formatNumber(metrics.lufs_integrated, 1, ' LUFS')}
              delta={deltas?.lufs}
              previewValue={pVals?.lufs}
              help="Integrated perceived loudness. More negative values are quieter."
            />
            <VoiceMetricChip
              label="Peak"
              value={formatNumber(metrics.peak_dbfs, 1, ' dBFS')}
              delta={deltas?.peak}
              previewValue={pVals?.peak}
              help="Highest sample peak in the reference."
            />


            <VoiceMetricChip
              label="True peak"
              value={formatNumber(truePeak, 1, ' dBTP')}
              help="Estimated inter-sample peak when available."
            />
          </div>
          <div className="flex flex-col gap-2">
            <VoiceFingerprint metrics={metrics} />
          </div>
        </div>

      </div>}
    </div>
  )
}

// Shape persisted by /omnivoice/save into voice.selections -- see app.py's omnivoice_save
// handler. stitch_plan is the raw (snake_case) editor payload, kept verbatim so a voice
// assembled in Stitch Studio can later be reopened there instead of only existing as a
// flattened audio blob (candidate_id-only clips are the exception: those reference the
// ephemeral in-memory audition cache and can't be recovered once it's evicted/restarted).
interface OmniVoiceSelections {
  engine?: string
  stitch_plan?: {
    clips?: {
      segment_id?: string
      candidate_id?: string
      voice_id?: string
      trim_start_ms?: number
      trim_end_ms?: number
      fade_in_ms?: number
      fade_out_ms?: number
    }[]
    padding_ms?: number[]
    crossfade_ms?: number
    segment_target_dbfs?: number
    final_target_dbfs?: number
    final_ceiling_db?: number
    compress?: { threshold_db: number; ratio: number } | null
  } | null
}

function toBase64FromUrl(url: string): Promise<string> {
  return fetch(url)
    .then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch audio (${r.status}): ${url}`)
      return r.arrayBuffer()
    })
    .then((buf) => {
      const bytes = new Uint8Array(buf)
      let binary = ''
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
      return btoa(binary)
    })
}

function ClipPlayerUrl({ segmentId, className }: { segmentId: string; className?: string }) {
  const url = `/omnivoice/segments/${encodeURIComponent(segmentId)}/audio`
  const [blob, setBlob] = useState<Blob | null>(null)
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to fetch audio (${r.status}): ${url}`)
        return r.blob()
      })
      .then((b) => {
        if (!cancelled) {
          setBlob(b)
          setSrc(URL.createObjectURL(b))
        }
      })
      .catch(() => {
        if (!cancelled) setSrc(url)
      })
    return () => {
      cancelled = true
    }
  }, [url])

  useEffect(() => {
    const u = src
    return () => {
      if (u && u.startsWith('blob:')) URL.revokeObjectURL(u)
    }
  }, [src])

  if (!src) return null

  return <MiniAudioDeck src={src} blob={blob} className={className} autoPlay={false} />
}

function VoiceCard({
  voice,
  busy,
  layoutMode,
  onUse,
  onDesignFrom,
  onCompare,
  onReopenInStitchStudio,
  onDelete,
  onDuplicate,
  onSaveSampleText,
  onTranscribe,
  onNormalize,
  onTrimSilence,
  onFixAll,
  onSetDefault,
  onActivateForApi,
  onApplyReferenceEdits,
  onAnalyze,
  onUndo,
  onRefresh,
  autoOpenProsody,
  onAutoOpenProsodyConsumed,
  focusOnMount,
  onFocusOnMountConsumed,
  projects,
  onSetProject,
  libraryVersion,
  onOpenEngines,
}: {
  voice: VoiceMeta
  busy: boolean
  layoutMode: string
  onUse: () => void
  onDesignFrom: (() => void) | null
  onCompare: () => void
  onReopenInStitchStudio: (() => void) | null
  onDelete: () => void
  // Fork this voice into a brand-new voice_id. Omitting variantFilename forks whichever
  // audio is currently active; a specific variantFilename forks that variant without
  // changing which one is active on the source voice.
  onDuplicate: (variantFilename?: string) => Promise<VoiceMeta | null>
  onSaveSampleText: (text: string) => Promise<void>
  onTranscribe: () => Promise<boolean>
  onNormalize: (voiceId: string) => Promise<void>
  onTrimSilence: (voiceId: string) => Promise<void>
  onFixAll: () => void
  onSetDefault: (() => void) | null
  onActivateForApi: () => void
  onApplyReferenceEdits: (voiceId: string, edits: StitchPlanRegionEdit[]) => Promise<void>
  onAnalyze: () => void
  onUndo: () => void
  // Re-fetches the voices list from the parent so this card's `voice`/`metrics` props
  // reflect whichever variant is now active — variant promotion swaps audio in place
  // without changing voice_id, so nothing else would otherwise trigger a refetch.
  onRefresh: () => Promise<void>
  // True right after this voice was created via a Stitch Studio save — pops its Adjust
  // Prosody popover open and scrolls it into view so the user lands straight in the
  // prosody workflow instead of having to find the new voice manually.
  autoOpenProsody?: boolean
  onAutoOpenProsodyConsumed?: () => void
  // True when a health diagnostic navigated here and identified this exact voice.
  focusOnMount?: boolean
  onFocusOnMountConsumed?: () => void
  projects: Project[]
  onSetProject: (voiceId: string, projectId: string) => void
  // Bumped whenever the library reloads, so the Engines row refetches a voice's binding status
  // after any edit to its transcript or audio.
  libraryVersion: number
  onOpenEngines: () => void
}) {

  const reducedMotion = useReducedMotionSafe()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(voice.sample_text)
  const [saving, setSaving] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [editingAudio, setEditingAudio] = useState(false)
  const [editorAudio, setEditorAudio] = useState<string | null>(null)
  const [regionEdits, setRegionEdits] = useState<StitchPlanRegionEdit[]>([])
  // Whether one of this card's own popovers (Adjust prosody / More actions) is open. The popover
  // content is portaled to <body> and visually overlaps the card, which steals the pointer's
  // hit-test target and makes framer-motion's whileHover think the card was left — collapsing the
  // hover-lift mid-interaction. Pin the lift on while either popover is open to stop that.
  const [prosodyPopoverOpen, setProsodyPopoverOpen] = useState(Boolean(autoOpenProsody))
  const [moreActionsPopoverOpen, setMoreActionsPopoverOpen] = useState(false)
  const [deepLinkFocused, setDeepLinkFocused] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null)

  // Deep-link: the caller (Stitch Studio after a save, the health banner's "Review" action)
  // asked for this card's prosody popover. Opening it is a pure function of the prop, so it is
  // applied during render: the initial state carries the mount case and the adjust below carries
  // a request that arrives while the card is already mounted. The effect keeps only the work
  // that really is external -- scrolling the DOM and consuming the one-shot store flag.
  const [autoOpenRequest, setAutoOpenRequest] = useState(autoOpenProsody)
  if (autoOpenProsody !== autoOpenRequest) {
    setAutoOpenRequest(autoOpenProsody)
    if (autoOpenProsody) setProsodyPopoverOpen(true)
  }
  useEffect(() => {
    if (!autoOpenProsody) return
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    onAutoOpenProsodyConsumed?.()
    // Only ever fire once per mount for a freshly-stitched voice — consuming clears the
    // store flag so this doesn't retrigger if the parent re-renders the card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenProsody])

  useEffect(() => {
    if (!focusOnMount) return
    const card = cardRef.current
    if (!card) return
    card.scrollIntoView({ behavior: 'smooth', block: 'center' })
    card.focus({ preventScroll: true })
    setDeepLinkFocused(true)
    onFocusOnMountConsumed?.()
    const timer = window.setTimeout(() => setDeepLinkFocused(false), 3500)
    return () => window.clearTimeout(timer)
    // The parent consumes the one-shot target immediately after this card mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusOnMount])

  const [analysisExpanded, setAnalysisExpanded] = useState(() => getPref('voiceLibrary.analysisExpanded', true))
  const [preserveOriginal, setPreserveOriginal] = useState(true)
  const [editorVoiceId, setEditorVoiceId] = useState(voice.voice_id)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const needsReview = voiceTranscriptNeedsReview(voice)
  const transcriptSource = voiceTranscriptSource(voice)
  const whisperTranscript = (voice.asr?.whisper_transcript || '').trim()
  const metrics = getVoiceMetrics(voice)
  const reviewMessage =
    voice.asr?.suggestion ||
    (needsReview
      ? 'Review the transcript before using Qwen backends.'
      : 'Transcript is ready for Qwen backends.')

  const hasWhisperReplacement = Boolean(
    whisperTranscript && whisperTranscript !== voice.sample_text.trim(),
  )
  // Triage-derived hint for whether Auto mode will resolve to Precise for this clip —
  // computed here (it needs Voice Library's own reference-analysis metrics) and handed
  // to the shared prosody editor/controls below.
  const triage = metrics?.triage ?? null

  // Single source of truth for this card's prosody session: settings, alignment,
  // preview, and the variant list. Shared verbatim with the Voice Edit page via
  // useProsodyEditor/ProsodyControls/ProsodyVariantsList.
  const editor = useProsodyEditor(
    voice,
    onRefresh,
    (entry) => onDuplicate(entry.is_original ? undefined : entry.filename),
  )

  useEffect(() => {
    editor.setAutoTriagePrecise(triage?.mode === 'precise')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triage?.mode])

  const commit = async () => {
    const trimmed = draft.trim()
    setEditing(false)
    if (!trimmed || trimmed === voice.sample_text) {
      setDraft(voice.sample_text)
      return
    }
    setSaving(true)
    try {
      await onSaveSampleText(trimmed)
    } finally {
      setSaving(false)
    }
  }

  const mutationVoiceId = async () => {
    if (!preserveOriginal) return voice.voice_id
    const copy = await onDuplicate()
    return copy?.voice_id ?? null
  }

  const openAudioEditor = async () => {
    const targetId = await mutationVoiceId()
    if (!targetId) return
    const detail = await getVoice(targetId)
    setEditorVoiceId(targetId)
    setEditorAudio(detail.audio_base64 ?? null)
    setRegionEdits([])
    setEditingAudio(true)
  }

  const runMutation = async (action: (voiceId: string) => Promise<void>) => {
    const targetId = await mutationVoiceId()
    if (targetId) await action(targetId)
  }


  return (
    <motion.div
      ref={cardRef}
      data-testid="voice-card"
      data-voice-id={voice.voice_id}
      tabIndex={-1}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: reducedMotion || !(prosodyPopoverOpen || moreActionsPopoverOpen) ? 0 : -2 }}
      whileHover={reducedMotion ? {} : { y: -2 }}
      className={cn(
        'flex flex-col gap-3 rounded-panel border border-border bg-card p-4 text-card-foreground shadow-sm transition-shadow duration-200 hover:border-border/80 hover:shadow-lg',
        deepLinkFocused && 'ring-2 ring-cyan-400 ring-offset-2 ring-offset-background',
      )}
    >

  <div className="space-y-1.5">
        <ProsodyVariantsList editor={editor} layout="compact" />

       <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 break-all text-sm font-medium">{voice.voice_id}</p>
          {voice.family_id && (
            <span className="inline-flex items-center rounded-full border border-purple-500/30 bg-purple-500/10 px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-purple-400">
              Family: {voice.family_id}
            </span>
          )}
          {voice.is_default && (
            <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-warning">
              <Star className="size-3 fill-current" />
              Default
            </span>
          )}
          {voice.api_active && (
            <span className="inline-flex items-center gap-1 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-px text-[9px] font-medium uppercase text-cyan-400">
              <Radio className="size-3" /> API default
            </span>
          )}
          <span
            className={
              'inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[9px] font-medium uppercase tracking-wide ' +
              (needsReview
                ? 'border-warning/30 bg-warning/10 text-warning'
                : 'border-success/30 bg-success/10 text-success')
            }
            title={reviewMessage}
          >
            {needsReview ? <AlertTriangle className="size-3" /> : <CheckCircle2 className="size-3" />}
            {needsReview ? 'Review text' : transcriptSource}
          </span>
        </div>
        <p className="line-clamp-2 text-xs text-muted-foreground">{voice.description}</p>
        <VoiceSourceBadges voice={voice} />
      </div>

      {needsReview && (
        <div className="rounded border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
          {reviewMessage}
        </div>
      )}

       <div className="rounded-control border border-border/60 bg-muted/20 p-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              Reference text
            </p>
            <div className="flex shrink-0 items-center gap-2">
              {(!editor.hasTranscript || hasWhisperReplacement) && !editing && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-1.5 text-[10px] text-cyan-400 hover:bg-cyan-500/10 hover:text-cyan-300"
                  disabled={busy || transcribing}
                  onClick={() => {
                    if (
                      hasWhisperReplacement &&
                      !window.confirm(
                        'Whisper found a different transcript. Replace the current reference text? ' +
                          'Your current text will be overwritten.',
                      )
                    ) {
                      return
                    }
                    setTranscribing(true)
                    void onTranscribe().finally(() => setTranscribing(false))
                  }}
                  title={
                    hasWhisperReplacement
                      ? 'Replace the current reference text with Whisper output'
                      : 'Generate a reference transcript with Whisper'
                  }
                >
                  <Wand2 className="size-3" />
                  {transcribing
                    ? 'Transcribing…'
                    : hasWhisperReplacement
                      ? 'Use Whisper transcript'
                      : 'Generate with Whisper'}
                </Button>
              )}
              <span className="text-[10px] text-muted-foreground">{transcriptSource}</span>
            </div>
          </div>
         {editing ? (
           <textarea
             ref={inputRef}
             value={draft}
             onChange={(e) => setDraft(e.target.value)}
             onBlur={commit}
             onKeyDown={(e) => {
               if (e.key === 'Enter' && !e.shiftKey) {
                 e.preventDefault()
                 commit()
               } else if (e.key === 'Escape') {
                 e.preventDefault()
                 setDraft(voice.sample_text)
                 setEditing(false)
               }
             }}
             rows={2}
             className="w-full resize-none rounded border border-cyan-500/40 bg-background px-2 py-1 text-xs text-foreground outline-none"
           />
         ) : (
           <p
             className="cursor-text text-xs text-foreground hover:text-cyan-400"
             title="Click to edit — this is the cloning transcript, so it must match the audio"
             onClick={() => {
               setDraft(voice.sample_text)
               setEditing(true)
             }}
           >
             {voice.sample_text || '(no reference text — click to add)'}
             {saving && ' (saving…)'}
           </p>
         )}
         {whisperTranscript && whisperTranscript !== voice.sample_text && (
           <p className="mt-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
             Whisper heard: "{whisperTranscript}"
           </p>
         )}
       </div>

      <VoiceEnginesRow
        voiceId={voice.voice_id}
        transcript={voice.sample_text}
        refreshToken={libraryVersion}
        onTranscribe={onTranscribe}
        onOpenEngines={onOpenEngines}
      />

       <QualityGatePanel
         voice={voice}
         busy={busy}
         onNormalize={() => { void runMutation(onNormalize) }}
         onTrimSilence={() => { void runMutation(onTrimSilence) }}
         onFixAll={onFixAll}
       />

          <VoiceMetricsPanel metrics={metrics} busy={busy} onAnalyze={onAnalyze} expanded={analysisExpanded} onToggle={() => setAnalysisExpanded((value) => { setPref('voiceLibrary.analysisExpanded', !value); return !value })} previewMetrics={editor.previewMetrics} layoutMode={layoutMode} />




        <div className="relative group space-y-1">
          <div className="rounded border border-border/60 bg-muted/10 p-2 pt-3">
            <AlignmentCompare
              key={editor.activeFilename}
              voiceId={voice.voice_id}
              adjustedBase64={editor.preview?.audioBase64}
              adjustedSampleCount={editor.preview?.sampleCount}
              boundaryPlan={editor.preview?.plan ?? []}
              boundaries={editor.alignBoundaries}
              overrides={editor.targetOverrides}
              onNudgeTarget={editor.previewBusy ? undefined : editor.nudgeTarget}
              onResetTarget={editor.previewBusy ? undefined : editor.resetTarget}
              stylePreset={editor.preview ? editor.stylePreset : undefined}
            />
          </div>
          {editor.preview && (
            <button
              onClick={() => editor.clearPreview()}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded bg-background/80 p-1 text-[10px] hover:bg-background opacity-0 group-hover:opacity-100 transition-opacity"
            >
              Clear
            </button>
          )}
        </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="min-w-32" onClick={onUse}>
          Use in Speak
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={openAudioEditor}><SlidersHorizontal /> Edit audio</Button>
         <Popover open={prosodyPopoverOpen} onOpenChange={setProsodyPopoverOpen}>
           <PopoverTrigger asChild>
             <Button size="sm" variant="outline" disabled={busy}>
               <FoldHorizontal /> Adjust prosody <ChevronDown />
             </Button>
           </PopoverTrigger>
           <PopoverContent align="start" side="bottom" collisionPadding={16} className="w-72 max-h-[min(80vh,34rem)] overflow-y-auto">
             <p className="text-xs font-medium mb-2">Prosody Settings</p>
             <div data-testid="prosody-editor-panel" data-layout="compact">
              <ProsodyControls
                editor={editor}
                layout="compact"
                busy={busy}
                onTranscribe={async () => {
                  setTranscribing(true)
                  try {
                    return await onTranscribe()
                  } finally {
                    setTranscribing(false)
                  }
                }}
              />
             </div>
           </PopoverContent>
         </Popover>

        <Popover open={moreActionsPopoverOpen} onOpenChange={setMoreActionsPopoverOpen}><PopoverTrigger asChild><Button data-testid="voice-actions-trigger" size="icon-sm" variant="outline" aria-label="More voice actions" tooltip="More voice actions"><MoreHorizontal /></Button></PopoverTrigger><PopoverContent align="end" className="w-64 gap-1 p-1.5">
          {voice.mounted_reference ? (
            <div className="mb-1 rounded border border-warning/30 bg-warning/10 p-2 text-xs">
              <label className="flex items-center gap-2 font-medium text-warning">
                <input type="checkbox" checked={preserveOriginal} onChange={(event) => setPreserveOriginal(event.target.checked)} />
                Edit audio operations on a copy
              </label>
              <p className="mt-1 text-[10px] text-warning/80">
                This voice is backed by a mounted, read-only file — edits will be made on a new
                copy so the source stays intact. Unchecking this will fail with a clear error
                rather than silently corrupting or losing the mounted source.
              </p>
            </div>
          ) : (
            <label className="mb-1 flex items-center gap-2 rounded bg-muted/30 p-2 text-xs"><input type="checkbox" checked={preserveOriginal} onChange={(event) => setPreserveOriginal(event.target.checked)} /> Edit audio operations on a copy</label>
          )}
          <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => onDuplicate()} title="Materialize the currently-active audio as a brand-new, independent voice_id"><GitFork /> Fork to independent voice_id</Button>
          <Button size="sm" variant="ghost" className="w-full justify-start" disabled={voice.api_active} onClick={onActivateForApi}><Radio /> Activate for API</Button>
          {onDesignFrom && <Button size="sm" variant="ghost" className="w-full justify-start" onClick={onDesignFrom}><Sparkles /> Design from voice</Button>}
          <Button data-testid="voice-compare-engines" size="sm" variant="ghost" className="w-full justify-start" onClick={onCompare} title="Render this voice on every installed cloning engine and rate them"><Columns2 /> Compare engines</Button>
          {onReopenInStitchStudio && <Button size="sm" variant="ghost" className="w-full justify-start" onClick={onReopenInStitchStudio}><Layers /> Open in Stitch Studio</Button>}
          <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => setEditing(true)}><Pencil /> Edit transcript</Button>
          <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => runMutation(onNormalize)}><Wand2 /> Normalize loudness</Button>
          <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => runMutation(onTrimSilence)}><Scissors /> Trim boundary silence</Button>
          {onSetDefault && <Button data-testid="voice-set-default" size="sm" variant="ghost" className="w-full justify-start" disabled={voice.is_default} onClick={onSetDefault}><Star /> Set family default</Button>}
          {voice.undo_available && <Button size="sm" variant="ghost" className="w-full justify-start" onClick={onUndo}><Undo2 /> Undo last audio edit</Button>}
           <Button size="sm" variant="ghost" className="w-full justify-start" onClick={onAnalyze}><RefreshCcw className="size-3.5" /> Refresh analysis</Button>
           <div className="my-1 border-t border-border" />
           <div className="px-1.5 py-1">
             <label className="mb-1 flex items-center gap-1 text-[10px] font-medium text-muted-foreground"><Folder className="size-3" /> Accent Design Project</label>
             <Select
               value={voice.project_id || UNGROUPED_VALUE}
               onValueChange={(v) => onSetProject(voice.voice_id, v === UNGROUPED_VALUE ? '' : v)}
             >
               <SelectTrigger className="h-7 w-full text-xs"><SelectValue placeholder="Ungrouped" /></SelectTrigger>
               <SelectContent>
                 <SelectGroup>
                   <SelectItem value={UNGROUPED_VALUE}>Ungrouped</SelectItem>
                   {projects.map((p) => (
                     <SelectItem key={p.project_id} value={p.project_id}>{p.name}</SelectItem>
                   ))}
                 </SelectGroup>
               </SelectContent>
             </Select>
           </div>
           <div className="my-1 border-t border-border" />
           <Button size="sm" variant="ghost" className="w-full justify-start text-destructive hover:text-destructive" onClick={onDelete}><Trash2 /> Delete voice</Button>

        </PopoverContent></Popover>
      </div>
      {editingAudio && editorAudio && (
        <RegionEditor audioBase64={editorAudio} edits={regionEdits} pauseIntervals={metrics?.pause_intervals as [number, number][] | undefined} onChange={setRegionEdits} busy={busy} onClose={() => setEditingAudio(false)} onApply={async () => {
          await onApplyReferenceEdits(editorVoiceId, regionEdits)
          setEditingAudio(false)
        }} />
      )}
    </motion.div>
  )
}

export function VoiceLibraryPage() {
  const reducedMotion = useReducedMotionSafe()
  const voices = useAppStore((s) => s.voices)
  const segments = useAppStore((s) => s.ovLibrary)
  const storeSetVoices = useAppStore((s) => s.setVoices)
  const storeSetSegments = useAppStore((s) => s.setOvLibrary)

  const [error, setError] = useState<string | null>(null)
  const [busyVoiceId, setBusyVoiceId] = useState<string | null>(null)
  const [busySegmentId, setBusySegmentId] = useState<string | null>(null)

  const [segSearch, setSegSearch] = useState('')
  const [compareMode, setCompareMode] = useState(false)
  const [layoutMode, setLayoutMode] = useState(() => getPref('voiceLibrary.layout', 'grid-1'))
  const [projects, setProjects] = useState<Project[]>([])
  const [groupByProject, setGroupByProject] = useState(false)
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set())
  const [activeTab, setActiveTab] = useState<'voices' | 'builtin' | 'segments' | 'compare'>(() =>
    getPref<'voices' | 'builtin' | 'segments' | 'compare'>('voiceLibrary.tab', 'voices'),
  )
  // setPref only on genuine user-driven changes (Tabs onValueChange) -- not here, and not from
  // the deep-link adjust below. A useEffect keyed on activeTab also fires on the initial mount,
  // which would silently write the *default* value to the server the first time anyone opens
  // the library, before the user has chosen anything; the deep-link likewise must never
  // persist a tab the user did not pick.
  function selectTab(tab: 'voices' | 'builtin' | 'segments' | 'compare') {
    setActiveTab(tab)
    setPref('voiceLibrary.tab', tab)
  }
  // Set by "Compare engines" on a voice; the Compare tab uses it as its starting voice.
  const [compareVoice, setCompareVoice] = useState<string | null>(null)
  const setVoiceId = useAppStore((s) => s.setVoiceId)

  const setPage = useAppStore((s) => s.setPage)
  const setEditingVoice = useAppStore((s) => s.setEditingVoice)
  const setDesignEngine = useAppStore((s) => s.setDesignEngine)
  const openOvStitchEditor = useAppStore((s) => s.openOvStitchEditor)
  const replaceOvStitchPlan = useAppStore((s) => s.replaceOvStitchPlan)
  const deepLinkProsodyVoiceId = useAppStore((s) => s.deepLinkProsodyVoiceId)
  const setDeepLinkProsodyVoiceId = useAppStore((s) => s.setDeepLinkProsodyVoiceId)
  const voiceLibraryFocusVoiceId = useAppStore((s) => s.voiceLibraryFocusVoiceId)
  const setVoiceLibraryFocusVoiceId = useAppStore((s) => s.setVoiceLibraryFocusVoiceId)

  // Both deep-link targets identify a voice, which only renders under the "voices" tab.
  // Without this, a stale persisted "segments" tab (from an earlier session or, in E2E,
  // an earlier spec) hides the card the caller is trying to focus. Applied during render
  // rather than from an effect so no frame paints the wrong tab, and it writes state only --
  // deliberately NOT selectTab(), so the deep-link never persists a tab preference (see below).
  if ((voiceLibraryFocusVoiceId || deepLinkProsodyVoiceId) && activeTab !== 'voices') {
    setActiveTab('voices')
  }

  const [libraryVersion, setLibraryVersion] = useState(0)

  async function refresh() {
    const [v, segs, projs] = await Promise.all([
      listVoices().catch((err) => {
        setError(err instanceof Error ? err.message : String(err))
        return [] as VoiceMeta[]
      }),
      listOmniVoiceSegments().catch(() => [] as SegmentMeta[]),
      listProjects().catch(() => [] as Project[]),
    ])
    storeSetVoices(v)
    storeSetSegments(segs)
    setProjects(projs)
    setLibraryVersion((version) => version + 1)
  }

  // Whether a load has ever completed. The store starts empty, so without this "you have no
  // voices" and "we have not asked yet" are the same state and the empty surfaces claim the
  // former while the latter is true. It is also the signal automation waits on before judging
  // the library empty, instead of inferring it from a card count that is briefly zero.
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    // The effect body itself only starts the load; `loaded` flips in the continuation, after
    // the promise settles, so nothing here writes state synchronously.
    void (async () => {
      try {
        await refresh()
      } finally {
        setLoaded(true)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const filteredSegments = useMemo(() => {
    if (!segSearch.trim()) return segments
    const q = segSearch.trim().toLowerCase()
    return segments.filter((s) => {
      if (s.text.toLowerCase().includes(q)) return true
      return (s.tags ?? []).some((t) => (t ?? '').toLowerCase().includes(q))
    })
  }, [segments, segSearch])

  function selectLayout(mode: typeof layoutMode) {
    setLayoutMode(mode)
    setPref('voiceLibrary.layout', mode)
  }

  async function insertSegmentIntoStitchEditor(seg: SegmentMeta) {
    setError(null)
    try {
      const clip = await createStitchClipFromSegment(seg)
      openOvStitchEditor({ incomingClip: clip })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  // Only meaningful for chip-based voices: re-opens VoiceDesignPanel pre-filled with this
  // voice's chip selections so the user can tweak and save as a NEW voice (always forks --
  // re-generates the reference audio, unlike editing reference text below). Voices built via
  // Stitch Studio/OmniVoice don't have chip selections, so this action isn't offered for them
  // (setDesignEngine('qwen') here is what was missing before, which used to route stitch-plan
  // voices into the wrong panel and crash).
  async function designFromVoice(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      const full = await getVoice(voiceId)
      setEditingVoice({
        voiceId: full.voice_id,
        description: full.description,
        sampleText: full.sample_text,
        language: full.language,
        seed: full.seed ?? null,
        selections: (full.selections as ChipSelections | null | undefined) ?? null,
      })
      setDesignEngine('qwen')
      setPage('voice-design')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  // Rebuilds a Stitch Studio timeline from a voice's saved stitch_plan (its actual assembly
  // origin -- segment/voice refs, trims, fades, padding, DSP) so it can be re-arranged and
  // re-saved, instead of only ever existing as a flattened audio blob. Re-saving always forks
  // a new voice (no in-place audio replace yet); clips that only carried an ephemeral
  // candidate_id (never locked into the segment library) can't be recovered and are skipped.
  async function reopenInStitchStudio(voice: VoiceMeta) {
    setBusyVoiceId(voice.voice_id)
    setError(null)
    try {
      const sel = (voice.selections as OmniVoiceSelections | null | undefined) ?? null
      const plan = sel?.stitch_plan
      const planClips = plan?.clips ?? []

      const rebuilt: StitchPlanClip[] = []
      let skipped = 0
      for (const [i, c] of planClips.entries()) {
        if (c.segment_id) {
          const seg = segments.find((s) => s.segment_id === c.segment_id)
          if (!seg) {
            skipped++
            continue
          }
          const b64 = await toBase64FromUrl(
            `/omnivoice/segments/${encodeURIComponent(c.segment_id)}/audio`,
          )
          rebuilt.push({
            clipId: `clip_reopen_${Date.now()}_${i}`,
            ref: { segmentId: c.segment_id },
            text: seg.text,
            sourceAudioBase64: b64,
            sourceLabel: seg.text,
            sourceProject: seg.project_name ?? null,
            sourceOrigin: seg.engine || seg.instruct || null,
            sampleRate: seg.sample_rate ?? 24000,
            durationMs:
              typeof seg.duration_sec === 'number' && seg.duration_sec > 0
                ? Math.round(seg.duration_sec * 1000)
                : 0,
            trimStartMs: c.trim_start_ms ?? 0,
            trimEndMs: c.trim_end_ms ?? 0,
            fadeInMs: c.fade_in_ms ?? 0,
            fadeOutMs: c.fade_out_ms ?? 0,
          })
        } else if (c.voice_id) {
          const full = await getVoice(c.voice_id)
          if (!full.audio_base64) {
            skipped++
            continue
          }
          rebuilt.push({
            clipId: `clip_reopen_${Date.now()}_${i}`,
            ref: { voiceId: c.voice_id },
            text: full.sample_text,
            sourceAudioBase64: full.audio_base64,
            sourceLabel: full.display_name || full.description || full.sample_text || full.voice_id,
            sourceProject: full.project_name ?? null,
            sourceOrigin: full.source || 'Voice library',
            sampleRate: 24000,
            durationMs: 0,
            trimStartMs: c.trim_start_ms ?? 0,
            trimEndMs: c.trim_end_ms ?? 0,
            fadeInMs: c.fade_in_ms ?? 0,
            fadeOutMs: c.fade_out_ms ?? 0,
          })
        } else {
          skipped++
        }
      }

      if (rebuilt.length === 0) {
        setError(
          "This voice's original clips are no longer available (only ephemeral audition candidates were used, not saved segments) — it can't be reopened for editing.",
        )
        return
      }

      const baseDsp = useAppStore.getState().ovStitchPlanDsp
      const dsp: StitchPlanDsp = {
        ...baseDsp,
        crossfadeMs: plan?.crossfade_ms ?? baseDsp.crossfadeMs,
        segmentTargetDbfs: plan?.segment_target_dbfs ?? baseDsp.segmentTargetDbfs,
        finalTargetDbfs: plan?.final_target_dbfs ?? baseDsp.finalTargetDbfs,
        finalCeilingDb: plan?.final_ceiling_db ?? baseDsp.finalCeilingDb,
        compressEnabled: plan?.compress != null,
        compressThresholdDb: plan?.compress?.threshold_db ?? baseDsp.compressThresholdDb,
        compressRatio: plan?.compress?.ratio ?? baseDsp.compressRatio,
      }
      replaceOvStitchPlan({
        clips: rebuilt,
        paddingMs: plan?.padding_ms ?? new Array(Math.max(0, rebuilt.length - 1)).fill(0),
        dsp,
        regionEditsByClip: {},
      })
      // Rebuilding replaces the whole plan (not a single incoming clip like the quick-insert
      // modal), so it commits straight to the real Stitch Studio page instead of opening the
      // quick-insert draft -- there is no meaningful "decide where this goes" step here.
      setPage('stitch-studio')

      if (skipped > 0) {
        setError(
          `${skipped} clip(s) from the original assembly couldn't be recovered (ephemeral audition candidates) and were skipped.`,
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function saveSampleText(voiceId: string, text: string) {
    setError(null)
    try {
      await updateVoiceSampleText(voiceId, text)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function transcribe(voiceId: string): Promise<boolean> {
    setError(null)
    try {
      const updated = await transcribeVoiceReference(voiceId)
      await refresh()
      return Boolean(updated.sample_text?.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    }
  }

  async function remove(voiceId: string) {
    if (!window.confirm(`Delete voice ${voiceId}? This can't be undone.`)) return
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await deleteVoice(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function normalize(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await normalizeVoiceReference(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

// fixAll is currently not used in the main render loop
  async function fixAll(voiceId: string) {
    // Currently unused in favor of explicit fixes
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      const voice = await getVoice(voiceId)
      if (!voice) return
      const fixable = getFixableQualityWarnings(voice)
      for (const fix of fixable) {
        if (fix.action === 'normalize') {
          await normalize(voiceId)
        } else if (fix.action === 'trim') {
          await trimVoiceReferenceSilence(voiceId)
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function setDefault(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await setDefaultVoiceVariant(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }


  async function activateForApi(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await activateVoiceForApi(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  // Navigates to Speak with this voice selected, then bounces the runtime to actually
  // load/cache that voice's clone state -- so the next Generate click is guaranteed to
  // use the voice the user just picked, not whatever was previously active/default.
  async function applyVoiceForSpeak(voiceId: string) {
    setVoiceId(voiceId)
    setPage('speak')
    try {
      await warmVoice(voiceId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function applyReferenceEdits(voiceId: string, edits: StitchPlanRegionEdit[]) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await applyVoiceReferenceRegionEdits(voiceId, edits)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function duplicate(voiceId: string, variantFilename?: string): Promise<VoiceMeta | null> {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      const copy = await duplicateVoice(voiceId, variantFilename)
      await refresh()
      return copy
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function analyze(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await analyzeVoiceReference(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function undoAudioEdit(voiceId: string) {
    setBusyVoiceId(voiceId)
    setError(null)
    try {
      await undoVoiceReferenceEdit(voiceId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyVoiceId(null)
    }
  }

  async function removeSegment(segmentId: string) {
    if (!window.confirm('Delete this segment? This can’t be undone.')) return
    setBusySegmentId(segmentId)
    setError(null)
    try {
      await deleteOmniVoiceSegment(segmentId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusySegmentId(null)
    }
  }

  // "" project_id means Ungrouped -- Select can't carry null, so it's translated back to null here.
  async function moveVoiceToProject(voiceId: string, projectId: string) {
    setError(null)
    try {
      const project = projects.find((p) => p.project_id === projectId)
      await setVoiceProject(voiceId, projectId || null, project?.name ?? null)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function moveSegmentToProject(segmentId: string, projectId: string) {
    setError(null)
    try {
      const project = projects.find((p) => p.project_id === projectId)
      await setSegmentProject(segmentId, projectId || null, project?.name ?? null)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function createNewProject(name: string): Promise<Project | null> {
    if (!name.trim()) return null
    setError(null)
    try {
      const project = await createProject(name.trim())
      await refresh()
      return project
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return null
    }
  }

  function toggleProjectCollapsed(key: string) {
    setCollapsedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function groupByProjectKey<T extends { project_id?: string | null; project_name?: string | null }>(
    items: T[],
  ): Array<{ key: string; name: string; items: T[] }> {
    const groups = new Map<string, { key: string; name: string; items: T[] }>()
    for (const item of items) {
      const key = item.project_id || '__ungrouped__'
      const name = item.project_id ? item.project_name || 'Untitled project' : 'Ungrouped'
      if (!groups.has(key)) groups.set(key, { key, name, items: [] })
      groups.get(key)!.items.push(item)
    }
    const ordered = Array.from(groups.values()).sort((a, b) => {
      if (a.key === '__ungrouped__') return 1
      if (b.key === '__ungrouped__') return -1
      return a.name.localeCompare(b.name)
    })
    return ordered
  }

  const formatSegmentMeta = (m: SegmentMeta) => {
    const parts: string[] = []
    const tags = m.tags?.join(', ')
    if (tags) parts.push(tags)
    if (typeof m.duration_sec === 'number' && m.duration_sec > 0)
      parts.push(`${m.duration_sec.toFixed(1)}s`)
    if (m.created_at) {
      const d = new Date(m.created_at * 1000)
      parts.push(d.toLocaleDateString('en-GB', { month: 'short', day: '2-digit' }))
    }
    return parts.join(' · ')
  }

  const renderVoiceCard = (voice: VoiceMeta) => (
    <VoiceCard
      key={voice.voice_id}
      voice={voice}
      busy={busyVoiceId === voice.voice_id}
      layoutMode={layoutMode}
      onUse={() => { void applyVoiceForSpeak(voice.voice_id) }}
      onDesignFrom={
        hasChipSelections(voice.selections) ? () => designFromVoice(voice.voice_id) : null
      }
      onCompare={() => {
        setCompareVoice(voice.voice_id)
        selectTab('compare')
      }}
      onReopenInStitchStudio={
        (voice.selections as OmniVoiceSelections | null | undefined)?.stitch_plan?.clips?.length
          ? () => reopenInStitchStudio(voice)
          : null
      }
      onDelete={() => remove(voice.voice_id)}
      onDuplicate={(variantFilename) => duplicate(voice.voice_id, variantFilename)}
      autoOpenProsody={deepLinkProsodyVoiceId === voice.voice_id}
      onAutoOpenProsodyConsumed={() => setDeepLinkProsodyVoiceId(null)}
      focusOnMount={voiceLibraryFocusVoiceId === voice.voice_id}
      onFocusOnMountConsumed={() => setVoiceLibraryFocusVoiceId(null)}
      onSaveSampleText={(text) => saveSampleText(voice.voice_id, text)}
      onTranscribe={() => transcribe(voice.voice_id)}
      onNormalize={(voiceId) => normalize(voiceId)}
      onTrimSilence={async (voiceId) => { await trimVoiceReferenceSilence(voiceId); await refresh() }}
      onFixAll={() => fixAll(voice.voice_id)}
      onSetDefault={voice.family_id ? () => setDefault(voice.voice_id) : null}
      onActivateForApi={() => activateForApi(voice.voice_id)}
      onApplyReferenceEdits={(voiceId, edits) => applyReferenceEdits(voiceId, edits)}
      onAnalyze={() => analyze(voice.voice_id)}
      onUndo={() => undoAudioEdit(voice.voice_id)}
      onRefresh={refresh}
      projects={projects}
      onSetProject={moveVoiceToProject}
      libraryVersion={libraryVersion}
      onOpenEngines={() => setPage('runtime')}
    />
  )

  const voiceGridClass = cn(
    "grid gap-4",
    layoutMode === 'grid-1' && "grid-cols-1",
    layoutMode === 'grid-2' && "grid-cols-1 sm:grid-cols-2",
    layoutMode === 'grid-3' && "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
    layoutMode === 'list' && "grid-cols-1"
  )

  const renderSegmentCard = (seg: SegmentMeta, i: number) => (
    <motion.div
      key={seg.segment_id}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: reducedMotion ? 0 : 0 }}
      transition={{ delay: i * 0.02 }}
      whileHover={reducedMotion ? {} : { y: -1 }}
      className="flex flex-col gap-2 rounded-panel border border-border bg-card p-3 text-card-foreground shadow-sm transition-shadow hover:shadow-lg"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1">
          <p className="text-xs">{seg.text}</p>
          <p className="mt-1 text-[10px] text-muted-foreground">
            {formatSegmentMeta(seg)}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="self-start"
          aria-label="Delete segment"
          title="Delete segment"
          disabled={busySegmentId === seg.segment_id}
          onClick={() => removeSegment(seg.segment_id)}
        >
          <Trash2 className="size-3.5 text-muted-foreground" />
        </Button>
      </div>

      <div className="flex flex-col gap-2">
        <div>
          <ClipPlayerUrl
            segmentId={seg.segment_id}
            className="w-full"
          />
        </div>
        <Button
          size="sm"
          className="gap-1 w-full"
          onClick={() => insertSegmentIntoStitchEditor(seg)}
        >
          <Plus className="size-3.5" />
          Insert into Stitch Studio
        </Button>
        <Select
          value={seg.project_id || UNGROUPED_VALUE}
          onValueChange={(v) =>
            moveSegmentToProject(seg.segment_id, v === UNGROUPED_VALUE ? '' : v)
          }
        >
          <SelectTrigger className="h-7 w-full text-xs">
            <Folder className="size-3 text-muted-foreground" />
            <SelectValue placeholder="Ungrouped" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value={UNGROUPED_VALUE}>Ungrouped</SelectItem>
              {projects.map((p) => (
                <SelectItem key={p.project_id} value={p.project_id}>{p.name}</SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
    </motion.div>
  )

  return (
    <div
      data-testid="voice-library"
      data-loaded={loaded ? 'true' : 'false'}
      className="flex flex-col gap-6"
    >
        <motion.div
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: reducedMotion ? 0 : 0 }}
          className="flex flex-col gap-1"
        >

         <div className="flex items-center justify-between">
           <PageHeader
             title="Voice Library"
             description="Voices you've designed and saved, ready to use in Speak or over the API."
           />
           <Button
             variant="outline"
             size="sm"
             onClick={() => setCompareMode(!compareMode)}
             className={cn(
               "gap-2 transition-all",
               compareMode ? "bg-primary text-primary-foreground border-primary" : ""
             )}
           >
            <Shuffle className="size-3.5" />
             {compareMode ? 'Exit Compare' : 'Compare Variants'}
           </Button>
         </div>
       </motion.div>

     {compareMode && (
        <motion.div
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          className="mb-8"
        >
          <VariantCompare />
        </motion.div>

     )}


      {error && <p className="text-sm text-destructive">{error}</p>}

      {/* Voices. The empty claims below are only made once a load has completed; until then the
          surface is honestly "working", which is also what automation waits on. */}
      {!loaded && voices.length === 0 && segments.length === 0 ? (
        <div data-testid="library-loading" aria-busy="true" className="flex flex-col gap-2">
          <p className="sr-only">Loading saved voices and segments…</p>
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full rounded-panel" />
          ))}
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(v) =>
            selectTab(
              v === 'segments' ? 'segments' : v === 'builtin' ? 'builtin' : v === 'compare' ? 'compare' : 'voices',
            )
          }
        >
          <TabsList>
            <TabsTrigger value="voices" data-testid="voice-library-tab-voices">My voices</TabsTrigger>
            <TabsTrigger value="builtin" data-testid="voice-library-tab-builtin">Built-in voices</TabsTrigger>
            <TabsTrigger value="segments" data-testid="voice-library-tab-segments">Segments</TabsTrigger>
            <TabsTrigger value="compare" data-testid="voice-library-tab-compare">Compare</TabsTrigger>
          </TabsList>
          <TabsContent value="voices" className="flex flex-col gap-6">
          {voices.length === 0 && !error && (
            <EmptyState
              className="py-16"
              title="No voices saved yet"
              description="Design a voice or clone one from a reference clip. Built-in voices are ready to use immediately."
              actionLabel="Design your first voice"
              onAction={() => setPage('voice-design')}
            />
          )}
          {voices.length > 0 && (
            <section className="flex flex-col gap-3">
               <div className="flex items-center justify-between">
                 <h2 className="text-sm font-semibold tracking-tight">
                   Saved voices ({voices.length})
                 </h2>
                 <div className="flex items-center gap-2">
                   <Button
                     size="sm"
                     variant="outline"
                     className="gap-1"
                     onClick={async () => {
                       const name = window.prompt('New Accent Design Project name:')
                       if (name?.trim()) await createNewProject(name)
                     }}
                   >
                     <FolderPlus className="size-3.5" /> New project
                   </Button>
                   <Button
                     data-testid="voice-library-group-by-project"
                     variant={groupByProject ? 'secondary' : 'ghost'}
                     size="icon-sm"
                     onClick={() => setGroupByProject((v) => !v)}
                     title="Group by project"
                   >
                     <Folder className="size-3.5" />
                   </Button>
                   <div className="flex items-center gap-1 rounded-control bg-muted/50 p-1">
                     <Button
                       variant={layoutMode === 'grid-1' ? 'secondary' : 'ghost'}
                       size="icon-sm"
                      onClick={() => selectLayout('grid-1')}
                       title="Single column"
                     >
                       <LayoutGrid className="size-3.5" />
                     </Button>
                     <Button
                       variant={layoutMode === 'grid-2' ? 'secondary' : 'ghost'}
                       size="icon-sm"
                      onClick={() => selectLayout('grid-2')}
                       title="Two columns"
                     >
                       <Columns2 className="size-3.5" />
                     </Button>
                     <Button
                       variant={layoutMode === 'grid-3' ? 'secondary' : 'ghost'}
                       size="icon-sm"
                      onClick={() => selectLayout('grid-3')}
                       title="Three columns"
                     >
                       <Columns3 className="size-3.5" />
                     </Button>
                     <Button
                       variant={layoutMode === 'list' ? 'secondary' : 'ghost'}
                       size="icon-sm"
                      onClick={() => selectLayout('list')}
                       title="List view"
                     >
                       <Rows className="size-3.5" />
                     </Button>
                   </div>
                 </div>
               </div>

            {groupByProject ? (
              <div className="flex flex-col gap-4">
                {groupByProjectKey(voices).map((group) => {
                  const collapsed = collapsedProjects.has(group.key)
                  return (
                    <div key={group.key} className="flex flex-col gap-2">
                      <button
                        type="button"
                        className="flex items-center gap-2 text-left text-xs font-semibold text-muted-foreground hover:text-foreground"
                        onClick={() => toggleProjectCollapsed(group.key)}
                      >
                        <ChevronDown className={cn('size-3.5 transition-transform', collapsed && '-rotate-90')} />
                        <Folder className="size-3.5" />
                        {group.name} ({group.items.length})
                      </button>
                      {!collapsed && (
                        <div className={voiceGridClass}>
                          {group.items.map((voice) => renderVoiceCard(voice))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className={voiceGridClass}>
                {voices.map((voice) => renderVoiceCard(voice))}
              </div>
            )}

            </section>
          )}
          </TabsContent>

          <TabsContent value="builtin" className="flex flex-col gap-6">
            <BuiltInVoicesTab />
          </TabsContent>

          <TabsContent value="compare" className="flex flex-col gap-6">
            <CompareTab startVoice={compareVoice} onStarted={() => setCompareVoice(null)} />
          </TabsContent>

          <TabsContent value="segments" className="flex flex-col gap-6">
          {/* Saved segments */}
          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold tracking-tight">
                  Saved segments ({segments.length})
                </h2>
                <p className="text-[10px] text-muted-foreground">
                  Individual takes you can hear, reuse, and insert into Stitch Studio.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <input
                    type="text"
                    placeholder="Search segments…"
                    value={segSearch}
                    onChange={(e) => setSegSearch(e.target.value)}
                    className="h-8 w-48 rounded-md border border-border bg-muted/20 px-3 text-xs outline-none ring-0 focus:border-ring"
                  />
                </div>
              </div>
            </div>

            {segments.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-2 rounded-panel border border-dashed border-border py-10 text-center">
                  <AudioWaveform className="size-5 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">
                  No saved segments yet.
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setPage('voice-design')
                    setDesignEngine('omnivoice')
                  }}
                >
                  Generate segments with OmniVoice
                </Button>
              </div>
            )}

            {filteredSegments.length > 0 ? (
              groupByProject ? (
                <div className="flex flex-col gap-4">
                  {groupByProjectKey(filteredSegments).map((group) => {
                    const collapsed = collapsedProjects.has(`seg-${group.key}`)
                    return (
                      <div key={group.key} data-testid="segment-project-group" className="flex flex-col gap-2">
                        <button
                          type="button"
                          className="flex items-center gap-2 text-left text-xs font-semibold text-muted-foreground hover:text-foreground"
                          onClick={() => toggleProjectCollapsed(`seg-${group.key}`)}
                        >
                          <ChevronDown className={cn('size-3.5 transition-transform', collapsed && '-rotate-90')} />
                          <Folder className="size-3.5" />
                          {group.name} ({group.items.length})
                        </button>
                        {!collapsed && (
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            {group.items.map((seg, i) => renderSegmentCard(seg, i))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {filteredSegments.map((seg, i) => renderSegmentCard(seg, i))}
                </div>
              )
            ) : segSearch.trim() ? (
              <p className="text-xs text-muted-foreground">
                No segments match your search.
              </p>
            ) : null}
          </section>
          </TabsContent>
        </Tabs>
      )}
    </div>
  )
}

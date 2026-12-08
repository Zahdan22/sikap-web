import 'server-only'

import { supabaseAdmin } from '@/lib/supabase-admin'
import {
  jakartaDate,
  MEAL_ALLOWANCE_PHOTO_BUCKET,
} from '@/lib/meal-allowance'
import { resolveAttendancePenaltyRule } from '@/lib/attendance-penalty-rules'
import { loadAttendancePenaltyRuleHistory } from '@/lib/attendance-penalty-rule-store'
import { mealAllowancePointsApplyOn, type MealAllowancePointSetting } from '@/lib/meal-allowance-point-settings'
import { loadMealAllowancePointSetting } from '@/lib/meal-allowance-point-settings-store'

const PAGE_SIZE = 500
const STORAGE_REMOVE_CHUNK_SIZE = 1_000

type WorkPeriod = { id: number; tanggal_mulai: string; tanggal_selesai: string }
type MealClaim = { id: string; user_id: string; meal_date: string; photo_path: string | null }
type Schedule = { id: number; user_id: string | null; tanggal: string }
type ApprovedLeave = { user_id: string; tanggal_mulai: string; tanggal_selesai: string }
type CleanupState = { period_id: number; claims_deleted_at: string | null }

export type MealAllowanceCleanupSummary = {
  periods: number
  missingViolations: number
  claims: number
  photos: number
}

function chunks<T>(items: T[], size: number) {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size))
  return result
}

function claimKey(userId: string, date: string) {
  return `${userId}:${date}`
}

async function finishedPeriods(today: string, outletId: string) {
  const { data, error } = await supabaseAdmin
    .from('periode_kerja')
    .select('id,tanggal_mulai,tanggal_selesai')
    .eq('outlet_id', outletId)
    .lt('tanggal_selesai', today)
    .order('tanggal_selesai', { ascending: true })
  if (error) throw new Error('Periode jatah makan yang telah selesai belum dapat dimuat.')
  return (data || []) as WorkPeriod[]
}

/** Periods that have not ended yet, whose live meal reports must be kept. */
async function openPeriods(today: string, outletId: string) {
  const { data, error } = await supabaseAdmin
    .from('periode_kerja')
    .select('id,tanggal_mulai,tanggal_selesai')
    .eq('outlet_id', outletId)
    .gte('tanggal_selesai', today)
  if (error) throw new Error('Periode jatah makan yang masih berjalan belum dapat dimuat.')
  return (data || []) as WorkPeriod[]
}

function dateInPeriods(date: string, periods: WorkPeriod[]) {
  return periods.some((period) => period.tanggal_mulai <= date && period.tanggal_selesai >= date)
}

/**
 * Date ranges whose meal reports were already snapshotted and purged. Missing
 * reports on these dates come only from `meal_allowance_missing_violations`;
 * deriving them live would treat every purged (valid) report as missing.
 */
export async function snapshottedMealPeriods(outletId: string) {
  const { data: periods, error } = await supabaseAdmin
    .from('periode_kerja')
    .select('id,tanggal_mulai,tanggal_selesai')
    .eq('outlet_id', outletId)
  if (error) throw new Error('Periode jatah makan belum dapat dimuat.')
  const ids = (periods || []).map((period) => period.id)
  if (!ids.length) return [] as WorkPeriod[]
  const { data: cleanups, error: cleanupError } = await supabaseAdmin
    .from('meal_allowance_period_cleanups')
    .select('period_id')
    .in('period_id', ids)
  if (cleanupError) throw new Error('Status pembersihan jatah makan belum dapat dimuat.')
  const cleaned = new Set((cleanups || []).map((row) => row.period_id))
  return ((periods || []) as WorkPeriod[]).filter((period) => cleaned.has(period.id))
}

export function isSnapshottedMealDate(date: string, periods: WorkPeriod[]) {
  return dateInPeriods(date, periods)
}

async function claimsInPeriod(period: WorkPeriod, crewIds: string[], outletId: string) {
  if (!crewIds.length) return [] as MealClaim[]
  const rows: MealClaim[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from('meal_allowance_claims')
      .select('id,user_id,meal_date,photo_path')
      .eq('outlet_id', outletId)
      .in('user_id', crewIds)
      .gte('meal_date', period.tanggal_mulai)
      .lte('meal_date', period.tanggal_selesai)
      .order('id')
      .range(from, from + PAGE_SIZE - 1)
    if (error) throw new Error('Laporan jatah makan belum dapat dibersihkan.')
    const page = (data || []) as MealClaim[]
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

async function schedulesInPeriod(period: WorkPeriod, outletId: string) {
  const rows: Schedule[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from('schedule')
      .select('id,user_id,tanggal')
      .eq('outlet_id', outletId)
      .not('user_id', 'is', null)
      .gte('tanggal', period.tanggal_mulai)
      .lte('tanggal', period.tanggal_selesai)
      .order('id')
      .range(from, from + PAGE_SIZE - 1)
    if (error) throw new Error('Jadwal periode jatah makan belum dapat dimuat.')
    const page = (data || []) as Schedule[]
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

async function approvedLeavesInPeriod(period: WorkPeriod, outletId: string) {
  const rows: ApprovedLeave[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from('leave_request')
      .select('user_id,tanggal_mulai,tanggal_selesai')
      .eq('outlet_id', outletId)
      .eq('status', 'disetujui')
      .lte('tanggal_mulai', period.tanggal_selesai)
      .gte('tanggal_selesai', period.tanggal_mulai)
      .order('id')
      .range(from, from + PAGE_SIZE - 1)
    if (error) throw new Error('Data izin periode jatah makan belum dapat dimuat.')
    const page = (data || []) as ApprovedLeave[]
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

async function activeCrewIds(userIds: string[], outletId: string) {
  const ids = new Set<string>()
  for (const group of chunks([...new Set(userIds)], PAGE_SIZE)) {
    if (!group.length) continue
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id')
      .in('id', group)
      .eq('outlet_id', outletId)
      .eq('role', 'crew')
      .eq('status_aktif', true)
    if (error) throw new Error('Data crew jatah makan belum dapat dimuat.')
    for (const row of data || []) ids.add(row.id)
  }
  return ids
}

async function cleanupState(periodId: number) {
  const { data, error } = await supabaseAdmin
    .from('meal_allowance_period_cleanups')
    .select('period_id,claims_deleted_at')
    .eq('period_id', periodId)
    .maybeSingle()
  if (error) throw new Error('Status pembersihan jatah makan belum dapat dimuat.')
  return data as CleanupState | null
}

async function snapshotMissingViolations(period: WorkPeriod, claims: MealClaim[], outletId: string, pointSetting: MealAllowancePointSetting) {
  const [schedules, leaves, penaltyRulesResult] = await Promise.all([
    schedulesInPeriod(period, outletId),
    approvedLeavesInPeriod(period, outletId),
    loadAttendancePenaltyRuleHistory(outletId, period.tanggal_selesai),
  ])
  if (penaltyRulesResult.error) throw new Error('Aturan poin jatah makan belum dapat dimuat.')
  const crewIds = await activeCrewIds(schedules.flatMap((schedule) => schedule.user_id ? [schedule.user_id] : []), outletId)
  const reported = new Set(claims.map((claim) => claimKey(claim.user_id, claim.meal_date)))
  const missing = schedules.flatMap((schedule) => {
    if (!schedule.user_id || !crewIds.has(schedule.user_id)) return []
    if (!mealAllowancePointsApplyOn(schedule.tanggal, pointSetting) || reported.has(claimKey(schedule.user_id, schedule.tanggal))) return []
    const excused = leaves.some((leave) => leave.user_id === schedule.user_id && leave.tanggal_mulai <= schedule.tanggal && leave.tanggal_selesai >= schedule.tanggal)
    if (excused) return []
    const rule = resolveAttendancePenaltyRule(penaltyRulesResult.data, schedule.tanggal, { kind: 'missing_meal' })
    return rule ? [{ schedule_id: schedule.id, user_id: schedule.user_id, outlet_id: outletId, tanggal: schedule.tanggal, poin: rule.points }] : []
  })

  for (const group of chunks(missing, PAGE_SIZE)) {
    if (!group.length) continue
    const { error } = await supabaseAdmin
      .from('meal_allowance_missing_violations')
      .upsert(group, { onConflict: 'schedule_id', ignoreDuplicates: true })
    if (error) throw new Error('Pelanggaran jatah makan belum dapat disimpan.')
  }

  return missing.length
}

async function markSnapshotComplete(periodId: number, timestamp: string) {
  const { error } = await supabaseAdmin
    .from('meal_allowance_period_cleanups')
    .upsert({ period_id: periodId, snapshot_completed_at: timestamp }, { onConflict: 'period_id', ignoreDuplicates: true })
  if (error) throw new Error('Status pembersihan jatah makan belum dapat disimpan.')
}

async function removePhotos(paths: string[]) {
  for (const group of chunks(paths, STORAGE_REMOVE_CHUNK_SIZE)) {
    if (!group.length) continue
    const { error } = await supabaseAdmin.storage.from(MEAL_ALLOWANCE_PHOTO_BUCKET).remove(group)
    if (error) throw new Error('Foto jatah makan belum dapat dihapus. Pembersihan akan dicoba kembali.')
  }
}

async function removeClaims(claims: MealClaim[]) {
  for (const group of chunks(claims.map((claim) => claim.id), PAGE_SIZE)) {
    if (!group.length) continue
    const { error } = await supabaseAdmin.from('meal_allowance_claims').delete().in('id', group)
    if (error) throw new Error('Laporan jatah makan belum dapat dihapus. Pembersihan akan dicoba kembali.')
  }
}

async function markClaimsDeleted(periodId: number, timestamp: string) {
  const { error } = await supabaseAdmin
    .from('meal_allowance_period_cleanups')
    .update({ claims_deleted_at: timestamp })
    .eq('period_id', periodId)
  if (error) throw new Error('Status penghapusan laporan jatah makan belum dapat disimpan.')
}

/**
 * Purges the temporary meal report and food photo data for completed work
 * periods. The missing-report snapshot happens first so only real violations
 * survive after claims are removed.
 */
export async function purgeCompletedMealAllowanceData(outletId: string, now = new Date()): Promise<MealAllowanceCleanupSummary> {
  const today = jakartaDate(now)
  const summary: MealAllowanceCleanupSummary = { periods: 0, missingViolations: 0, claims: 0, photos: 0 }
  const pointSettingResult = await loadMealAllowancePointSetting(outletId)
  if (pointSettingResult.error) throw new Error('Pengaturan poin jatah makan belum dapat dimuat.')

  // Periods may overlap (for example a weekly period inside a monthly one).
  // Reports on dates that an unfinished period still covers stay in place;
  // that period's own cleanup removes them once it ends.
  const stillOpen = await openPeriods(today, outletId)

  for (const period of await finishedPeriods(today, outletId)) {
    const state = await cleanupState(period.id)
    // A completed period is immutable: its reports have already been removed
    // and missing reports have been retained. Do not reread every old period
    // each time someone opens a meal or violation page.
    if (state?.claims_deleted_at) {
      summary.periods += 1
      continue
    }

    const crewIds = await activeCrewIds([...(await schedulesInPeriod(period, outletId)).flatMap((schedule) => schedule.user_id ? [schedule.user_id] : [])], outletId)
    const claims = await claimsInPeriod(period, [...crewIds], outletId)
    if (!state) {
      summary.missingViolations += await snapshotMissingViolations(period, claims, outletId, pointSettingResult.data)
      await markSnapshotComplete(period.id, now.toISOString())
    }

    const removable = claims.filter((claim) => !dateInPeriods(claim.meal_date, stillOpen))
    if (removable.length) {
      const photos = [...new Set(removable.flatMap((claim) => claim.photo_path ? [claim.photo_path] : []))]
      await removePhotos(photos)
      await removeClaims(removable)
      summary.claims += removable.length
      summary.photos += photos.length
    }

    await markClaimsDeleted(period.id, now.toISOString())
    summary.periods += 1
  }

  return summary
}

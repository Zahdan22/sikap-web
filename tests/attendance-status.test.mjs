import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateCheckOut, isCheckOutGraceExpired, shouldCheckOutPreviousShift } from '../lib/attendance-status.ts'

const overnight = { tanggal: '2026-10-10', jamMulai: '18:00', jamSelesai: '01:00' }

test('check-out diblokir setelah batas 45 menit dan shift lintas hari memakai tanggal yang benar', () => {
  assert.equal(evaluateCheckOut(overnight, new Date('2026-10-10T18:45:00.000Z')), 'tepat_waktu')
  assert.equal(isCheckOutGraceExpired(overnight, new Date('2026-10-10T18:45:00.000Z')), false)
  assert.equal(isCheckOutGraceExpired(overnight, new Date('2026-10-10T18:45:01.000Z')), true)
  assert.throws(
    () => evaluateCheckOut(overnight, new Date('2026-10-10T18:45:01.000Z')),
    /Batas check-out.*sudah lewat/
  )
})

test('check-out kembali ke shift hari ini setelah batas shift malam kemarin lewat', () => {
  // Shift malam 16 Des 19:00-02:00 sudah check-in tetapi lupa check-out (batas 02:45 WIB tgl 17).
  const lastNight = { tanggal: '2026-12-16', jamMulai: '19:00:00', jamSelesai: '02:00:00' }
  const missedCheckout = { jam_masuk_aktual: '2026-12-16T12:00:00.000Z', jam_pulang_aktual: null }
  // 02:30 WIB tgl 17 masih boleh check-out shift semalam.
  assert.equal(shouldCheckOutPreviousShift(lastNight, missedCheckout, new Date('2026-12-16T19:30:00.000Z')), true)
  // 23:00 WIB tgl 17 harus memakai shift hari ini (16:00-23:00), bukan shift semalam.
  assert.equal(shouldCheckOutPreviousShift(lastNight, missedCheckout, new Date('2026-12-17T16:00:00.000Z')), false)
  // Shift biasa (tidak lintas hari) atau yang sudah check-out tidak pernah dipilih.
  assert.equal(shouldCheckOutPreviousShift({ tanggal: '2026-12-16', jamMulai: '16:00:00', jamSelesai: '23:00:00' }, missedCheckout, new Date('2026-12-16T16:30:00.000Z')), false)
  assert.equal(shouldCheckOutPreviousShift(lastNight, { ...missedCheckout, jam_pulang_aktual: '2026-12-16T19:05:00.000Z' }, new Date('2026-12-16T19:30:00.000Z')), false)
})

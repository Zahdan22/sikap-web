import { unstable_isUnrecognizedActionError } from 'next/navigation'

export const STALE_APP_MESSAGE = 'Aplikasi baru saja diperbarui. Muat ulang halaman ini, lalu kirim kembali.'

/**
 * Message for a Server Action call that threw before returning a result.
 * After a new deployment, a page opened earlier still calls the old action ID,
 * which the server no longer recognizes; reloading fixes it, not the network.
 */
export function actionFailureMessage(error: unknown, fallback: string) {
  return unstable_isUnrecognizedActionError(error) ? STALE_APP_MESSAGE : fallback
}

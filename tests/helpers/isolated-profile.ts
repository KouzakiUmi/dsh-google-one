import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, vi } from 'vitest'

/** Mount production components without ever opening the developer's profile ledger. */
export function useIsolatedProfile(): void {
  let directory: string | undefined
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'google-one-test-profile-'))
    // Simulate a fresh private Windows user as well: never put an external-profile test partition
    // under the actual developer's LocalAppData.
    if (process.platform === 'win32') vi.stubEnv('LOCALAPPDATA', directory)
    vi.stubEnv('DSH_PROFILE_DIR', join(directory, 'profile'))
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  })
}

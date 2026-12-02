import { runCoalescedProbe, type CoalescedProbes } from '../../git/remotes/coalesced-probe'
import type { ClassifiedError } from '../../../shared/errors/classified-error'
import type { ProjectRef } from './project-ref-parser'

export type ProjectRefResolution = {
  project: ProjectRef | null
  accessError?: ClassifiedError
}

const projectRefInFlight: CoalescedProbes<ProjectRefResolution> = new Map()

export function clearProjectRefInFlight(): void {
  projectRefInFlight.clear()
}

export async function runProjectRefProbeOnce(
  cacheKey: string,
  createProbe: (ownsKey: () => boolean) => Promise<ProjectRefResolution>
): Promise<ProjectRefResolution> {
  // Retire wedged probes so later retries can discover recovered hosts.
  return runCoalescedProbe(projectRefInFlight, cacheKey, createProbe)
}

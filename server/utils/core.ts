import type { Core } from '../../core/index'

let startup: Promise<Core> | null = null

/** Called once by server/plugins/core.ts with the promise that settles when the core is ready for the queue. */
export function setCoreStartup(ready: Promise<Core>): void {
  startup = ready
}

/** The core, once configuration, the database and recovery of interrupted sends are done. Rejects when startup failed. */
export function useCore(): Promise<Core> {
  return startup ?? Promise.reject(new Error('The core has not been started'))
}

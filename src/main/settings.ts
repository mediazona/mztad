import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface AppSettings {
  // Files up to this size (bytes on disk) are loaded into memory after
  // opening, which makes search/scroll much faster. 0 = never load;
  // Infinity = any size that fits in RAM (stored as null in JSON).
  maxInMemoryBytes: number
}

const GB = 2 ** 30

export const DEFAULT_SETTINGS: AppSettings = {
  maxInMemoryBytes: 4 * GB,
}

// Choices offered in File → Load Files Into Memory.
export const IN_MEMORY_CHOICES: Array<{ label: string; bytes: number }> = [
  { label: 'Off', bytes: 0 },
  { label: 'Up to 1 GB', bytes: 1 * GB },
  { label: 'Up to 2 GB', bytes: 2 * GB },
  { label: 'Up to 4 GB', bytes: 4 * GB },
  { label: 'Up to 8 GB', bytes: 8 * GB },
  { label: 'Up to 16 GB', bytes: 16 * GB },
  { label: 'Up to 32 GB', bytes: 32 * GB },
  { label: 'Any Size That Fits in RAM', bytes: Infinity },
]

export class Settings {
  private values: AppSettings = { ...DEFAULT_SETTINGS }
  private listeners = new Set<() => void>()

  constructor(private readonly file: string) {
    this.load()
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { maxInMemoryBytes?: unknown }
      if (raw.maxInMemoryBytes === null) this.values.maxInMemoryBytes = Infinity
      else if (typeof raw.maxInMemoryBytes === 'number' && raw.maxInMemoryBytes >= 0) {
        this.values.maxInMemoryBytes = raw.maxInMemoryBytes
      }
    } catch { /* corrupt file — keep defaults */ }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true })
      // JSON has no Infinity; null means "no limit".
      const out = {
        maxInMemoryBytes: Number.isFinite(this.values.maxInMemoryBytes)
          ? this.values.maxInMemoryBytes
          : null,
      }
      writeFileSync(this.file, JSON.stringify(out, null, 2))
    } catch { /* disk full / readonly — keep the in-memory value */ }
  }

  get(): AppSettings {
    return { ...this.values }
  }

  set(patch: Partial<AppSettings>): void {
    this.values = { ...this.values, ...patch }
    this.save()
    for (const fn of this.listeners) fn()
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
}

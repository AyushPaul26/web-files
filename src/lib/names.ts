import { computed } from 'vue'
import { locale, t } from '@/i18n'

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/
const MAX_NAME_LENGTH = 255

/** Windows treats names that only differ in case as the same file. */
export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export function splitName(name: string): { base: string; extension: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return { base: name, extension: '' }
  return { base: name.slice(0, dot), extension: name.slice(dot) }
}

export const extensionOf = (name: string) => splitName(name).extension.slice(1).toLowerCase()

/** Returns why a name cannot be used, or null when it is fine. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return t.value.nameMissing
  if (FORBIDDEN.test(name)) return t.value.nameCharacters
  if (/[. ]$/.test(name)) return t.value.nameEnd
  if (WINDOWS_RESERVED.test(name)) return t.value.nameReserved
  if (name.length > MAX_NAME_LENGTH) return t.value.nameTooLong
  return null
}

/** Turns a name from an untrusted archive into one Windows accepts. */
export function safeName(name: string): string {
  const cleaned = name.replace(new RegExp(FORBIDDEN, 'g'), '_').replace(/[. ]+$/, '') || '_'
  return WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned
}

/** The names in a folder, compared the way Windows does. */
export class NameSet {
  private readonly names: Set<string>

  constructor(names: Iterable<string> = []) {
    this.names = new Set([...names].map((name) => name.toLowerCase()))
  }

  has = (name: string) => this.names.has(name.toLowerCase())

  private reserve(make: (number: string) => string): string {
    let free = make('')
    for (let number = 2; this.has(free); number++) free = make(` (${number})`)
    this.names.add(free.toLowerCase())
    return free
  }

  /** Reserves a free name by adding a number: "photo.jpg" becomes "photo (2).jpg". */
  claim(name: string): string {
    const { base, extension } = splitName(name)
    return this.reserve((number) => `${base}${number}${extension}`)
  }

  /** Shortens the original name of a generated file, keeping its description, number and extension. */
  claimBounded(base: string, suffix: string, extension: string): string {
    const cleaned = base.replace(new RegExp(FORBIDDEN, 'g'), '_')
    return this.reserve((number) => {
      const room = Math.max(0, MAX_NAME_LENGTH - suffix.length - number.length - extension.length)
      const shortened = cleaned.slice(0, room).replace(/[\uD800-\uDBFF]$/, '')
      return `${shortened}${suffix}${number}${extension}`
    })
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit++
  } while (value >= 1023.95 && unit < units.length - 1)
  const digits = value < 10 ? 1 : 0
  const number = value.toLocaleString(locale.value, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
  return `${number} ${units[unit]}`
}

const dateFormat = computed(
  () => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }),
)
export const formatDate = (date: Date) => dateFormat.value.format(date)

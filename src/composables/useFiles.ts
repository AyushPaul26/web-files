import { computed, ref, shallowRef, watch } from 'vue'
import { t } from '@/i18n'
import { ArchiveError, isArchive, openArchive } from '@/lib/archives'
import { download } from '@/lib/download'
import {
  DiskFolder,
  fileEntry,
  folderFromFiles,
  MemoryFolder,
  type Entry,
  type FileEntry,
  type Folder,
} from '@/lib/folders'
import { nameProblem, NameSet } from '@/lib/names'
import {
  copyEntries,
  deleteEntries,
  explainError,
  moveEntries,
  renameEntry,
  type Failure,
  type JobOptions,
  type Progress,
} from '@/lib/operations'
import { combine, PdfError } from '@/lib/pdf'
import { findRisks, type Finding } from '@/lib/risk'
import type { Level, SearchResult } from '@/lib/search'
import { DiskTrash, MemoryTrash, TRASH } from '@/lib/trash'
import { forgetFolder, loadFolders, saveFolder } from '@/lib/storage'
import { type ZipArchive, zipFile } from '@/lib/zip'
import { useDialogs } from './useDialogs'

export interface Location {
  id: string
  name: string
  folder: Folder
  onDisk: boolean
}

export type { Level }

export interface Notice {
  kind: 'done' | 'problem'
  text: string
  failures?: Failure[]
  action?: { label: string; run(): void }
}

const UPLOADS = 'uploads'

const { ask } = useDialogs()

const locations = shallowRef<Location[]>([])
const current = shallowRef<Location | null>(null)
const path = shallowRef<Level[]>([])
const entries = shallowRef<Entry[]>([])
const loading = ref(false)
const selected = ref(new Set<string>())
const opened = shallowRef<FileEntry | null>(null)
const job = shallowRef<{ label: string; progress: Progress; cancel(): void } | null>(null)
const notice = shallowRef<Notice | null>(null)
/** Text typed in the editor that has not been saved yet. */
const editorChanged = ref(false)
/** Zips with edits that are not written back yet. */
const changedZips = shallowRef<ReadonlySet<ZipArchive>>(new Set())
/** Suspicious files in the opened archive. */
const archiveRisks = shallowRef<Finding[]>([])
/** Edited uploads that have not been downloaded yet. */
const undownloaded = shallowRef<ReadonlySet<string>>(new Set())

const here = computed(() => path.value.at(-1)?.folder ?? null)
const archive = computed(() => path.value.findLast((level) => level.archive)?.archive ?? null)
const archiveChanged = computed(() => !!archive.value && changedZips.value.has(archive.value))
const selection = computed(() => entries.value.filter((entry) => selected.value.has(entry.name)))
const unsaved = computed(
  () => editorChanged.value || changedZips.value.size > 0 || undownloaded.value.size > 0,
)
const inTrash = computed(
  () => here.value instanceof DiskFolder && path.value.some((level) => level.folder.name === TRASH),
)
const supportsDisk = 'showDirectoryPicker' in window

/** The part of the path that belongs to one zip, upload or disk folder. */
const container = computed<Level | null>(
  () => path.value.findLast((level) => level.archive) ?? path.value[0] ?? null,
)

const without = <T>(set: ReadonlySet<T>, ...items: T[]) =>
  new Set([...set].filter((item) => !items.includes(item)))

function problem(text: string, failures?: Failure[]) {
  notice.value = { kind: 'problem', text, failures }
}

const uploadKey = (name: string) =>
  [current.value?.id, ...path.value.slice(1).map((level) => level.folder.name), name].join('/')

/** Edits to an upload or to anything inside an uploaded folder. */
const undownloadedIn = (items: Entry[]) => {
  const keys = items.map((item) => uploadKey(item.name))
  return [...undownloaded.value].filter((edited) =>
    keys.some((key) => edited === key || edited.startsWith(`${key}/`)),
  )
}

// --- Moving around -------------------------------------------------------

let listing = 0

async function refresh() {
  const folder = here.value
  const request = ++listing
  if (!folder) {
    entries.value = []
    return
  }
  loading.value = true
  try {
    const list = await folder.list()
    if (request !== listing) return
    entries.value = list
    const names = new Set(list.map((entry) => entry.name))
    selected.value = new Set([...selected.value].filter((name) => names.has(name)))
  } catch (error) {
    if (request !== listing) return
    entries.value = []
    problem(t.value.cantOpen(folder.name, explainError(error)))
  } finally {
    if (request === listing) loading.value = false
  }
}

async function show(levels: Level[]) {
  path.value = levels
  entries.value = []
  selected.value = new Set()
  opened.value = null
  editorChanged.value = false
  await refresh()
}

// Checks again after unlocking, because the contents could not be read before.
watch(
  () => [archive.value, archive.value?.locked] as const,
  async ([zip, locked], _, onCleanup) => {
    let stopped = false
    onCleanup(() => (stopped = true))
    archiveRisks.value = []
    if (!zip) return
    const findings = await findRisks(await zip.root.list(), !locked).catch(() => [])
    if (!stopped) archiveRisks.value = findings
  },
)

async function mayCloseEditor(): Promise<boolean> {
  if (!editorChanged.value) return true
  const answer = await ask({
    title: t.value.discardTitle(opened.value?.name ?? ''),
    body: t.value.discardText,
    confirm: t.value.discard,
    cancel: t.value.keepEditing,
    danger: true,
  })
  if (answer === null) return false
  editorChanged.value = false
  return true
}

/** Asks before leaving a zip whose edits would be lost. `levels` is the new path. */
async function mayLeaveFor(levels: Level[]): Promise<boolean> {
  if (!(await mayCloseEditor())) return false
  const left = path.value
    .filter((level) => !levels.includes(level))
    .flatMap((level) => level.archive ?? [])
    .filter((zip) => changedZips.value.has(zip))
  if (!left.length) return true
  const answer = await ask({
    title: t.value.discardTitle(left.map((zip) => zip.name).join(', ')),
    body: t.value.discardZip,
    confirm: t.value.discard,
    cancel: t.value.keepEditing,
    danger: true,
  })
  if (answer === null) return false
  changedZips.value = without(changedZips.value, ...left)
  return true
}

async function goTo(location: Location) {
  if (!(await mayLeaveFor([]))) return
  if (location.folder instanceof DiskFolder) {
    const handle = location.folder.handle
    const options = { mode: 'read' } as const
    try {
      const granted =
        (await handle.queryPermission(options)) === 'granted' ||
        (await handle.requestPermission(options)) === 'granted'
      if (!granted) return problem(t.value.allowOpen(location.name))
    } catch (error) {
      return problem(t.value.cantOpen(location.name, explainError(error)))
    }
  }
  current.value = location
  await show([{ folder: location.folder }])
}

async function goUp(index: number) {
  const levels = path.value.slice(0, index + 1)
  if (levels.length < path.value.length && (await mayLeaveFor(levels))) await show(levels)
}

async function open(entry: Entry) {
  if (entry === opened.value) return
  if (!(await mayCloseEditor())) return
  if (entry.kind === 'directory') {
    const levels = path.value
    const folder = await entry.open()
    if (path.value === levels) await show([...levels, { folder }])
  } else if (isArchive(entry)) {
    await openZip(entry)
  } else if (await unlocked(archive.value)) {
    opened.value = entry
  }
}

/** Opens an archive, asking for a password when its contents can't be listed without one. */
async function readArchive(entry: FileEntry): Promise<ZipArchive | null> {
  const fail = (error: unknown) => {
    const reason =
      error instanceof ArchiveError
        ? { damaged: t.value.zipDamaged, large: t.value.archiveLarge, password: t.value.wrongPassword }[error.problem]
        : explainError(error)
    problem(t.value.cantOpen(entry.name, reason))
    return null
  }
  try {
    const file = await entry.read()
    try {
      return await openArchive(file, entry.name)
    } catch (error) {
      if (!(error instanceof ArchiveError && error.problem === 'password')) throw error
    }
    let opened: ZipArchive | null = null
    let failure: unknown
    await askPassword(entry.name, async (password) => {
      try {
        opened = await openArchive(file, entry.name, password)
      } catch (error) {
        if (error instanceof ArchiveError && error.problem === 'password') return false
        failure = error
      }
      return true
    }, t.value.wrongPasswordOrDamaged)
    return failure ? fail(failure) : opened
  } catch (error) {
    return fail(error)
  }
}

async function openZip(entry: FileEntry) {
  if (!(await unlocked(archive.value))) return
  const levels = path.value
  const openedBefore = opened.value
  loading.value = true
  const zip = await readArchive(entry)
  loading.value = false
  // Opening can take a while. Don't pull away what was opened or typed in the meantime.
  const isStillWanted = () => path.value === levels && opened.value === openedBefore
  if (zip && isStillWanted() && (await mayCloseEditor()) && isStillWanted()) await show([...levels, { folder: zip.root, archive: zip }])
}

/** Goes to where a search result is, and opens it. */
async function openResult({ entry, levels }: SearchResult) {
  if (!(await mayLeaveFor(levels))) return
  await show(levels)
  const found = entries.value.find((item) => item.name === entry.name)
  if (found) await open(found)
}

async function closeFile() {
  if (await mayCloseEditor()) opened.value = null
}

async function askPassword(
  name: string,
  check: (password: string) => Promise<boolean>,
  wrong = t.value.wrongPassword,
): Promise<boolean> {
  const answer = await ask({
    title: t.value.hasPassword(name),
    confirm: t.value.unlock,
    input: {
      label: t.value.password,
      type: 'password',
      check: async (value) => {
        try {
          return (await check(value)) ? null : wrong
        } catch (error) {
          return explainError(error)
        }
      },
    },
  })
  return answer !== null
}

const unlocked = async (zip: ZipArchive | null) =>
  !zip?.locked || askPassword(zip.name, (password) => zip.unlock(password))

// --- Locations -----------------------------------------------------------

async function restoreLocations() {
  try {
    const saved = await loadFolders()
    const folders = saved.map(({ id, handle }) => diskLocation(id, handle))
    locations.value = [...folders, ...locations.value]
  } catch {
    // Private windows may block storage. The app works, but forgets its folders.
  }
}

const diskLocation = (id: string, handle: FileSystemDirectoryHandle): Location => ({
  id,
  name: handle.name || t.value.drive,
  folder: new DiskFolder(handle),
  onDisk: true,
})

async function addDiskFolder(): Promise<Location | null> {
  let handle: FileSystemDirectoryHandle
  try {
    handle = await window.showDirectoryPicker!({ id: 'web-files', mode: 'read' })
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      problem(t.value.cantAddFolder(explainError(error)))
    }
    return null
  }
  for (const location of locations.value) {
    if (location.folder instanceof DiskFolder && (await location.folder.handle.isSameEntry(handle))) {
      return location
    }
  }
  const location = diskLocation(crypto.randomUUID(), handle)
  locations.value = [...locations.value, location]
  await saveFolder({ id: location.id, handle }).catch(() => {})
  return location
}

async function removeLocation(location: Location) {
  const isCurrent = current.value === location
  if (isCurrent && !(await mayLeaveFor([]))) return
  const lost = [...undownloaded.value].filter((key) => key.startsWith(`${location.id}/`))
  if (lost.length) {
    const answer = await ask({
      title: t.value.closeTitle(location.name),
      body: t.value.closeBody,
      confirm: t.value.closeConfirm,
      danger: true,
    })
    if (answer === null) return
    undownloaded.value = without(undownloaded.value, ...lost)
  }
  locations.value = locations.value.filter((item) => item !== location)
  if (location.onDisk) await forgetFolder(location.id).catch(() => {})
  if (isCurrent) {
    current.value = null
    await show([])
  }
}

/** Opens picked or dropped items as working copies. A single item opens right away. */
async function openUploads(items: Entry[]) {
  if (!items.length || !(await mayLeaveFor([]))) return
  let location = locations.value.find((item) => item.id === UPLOADS)
  if (!location) {
    const folder = new MemoryFolder(() => t.value.openedFiles)
    location = {
      id: UPLOADS,
      get name() {
        return folder.name
      },
      folder,
      onDisk: false,
    }
    locations.value = [...locations.value, location]
  }
  const before = new Set(await location.folder.names())
  await copyEntries(items, location.folder)
  await goTo(location)
  const only = items.length === 1 && entries.value.find((entry) => !before.has(entry.name))
  if (only) await open(only)
}

async function openFolderCopy(files: File[]) {
  if (!files.length) return problem(t.value.emptyPick)
  const name = files[0]!.webkitRelativePath.split('/')[0]
  if (!name) {
    // Some browsers, mostly on phones, let you pick separate files instead of a folder.
    problem(t.value.noFolderPick)
    return openUploads(files.map((file) => fileEntry(file)))
  }
  const folder = folderFromFiles(name, files)
  const location = { id: crypto.randomUUID(), name, folder, onDisk: false }
  locations.value = [...locations.value, location]
  await goTo(location)
}

// --- Changing files ------------------------------------------------------

function markChanged(level: Level | null) {
  if (level?.archive) changedZips.value = new Set([...changedZips.value, level.archive])
}

async function runJob(
  label: string,
  done: string,
  action: (options: JobOptions) => Promise<Failure[]>,
  /** Buttons to offer in the message afterwards. */
  offer: { done?: Notice['action']; failed?: Notice['action'] } = {},
) {
  if (job.value) return
  const controller = new AbortController()
  const cancel = () => controller.abort()
  job.value = { label, progress: { name: '', files: 0 }, cancel }
  notice.value = null
  try {
    const failures = await action({
      signal: controller.signal,
      onProgress: (progress) => (job.value = { label, progress, cancel }),
    })
    if (failures.length) {
      notice.value = { kind: 'problem', text: t.value.someFailed, failures, action: offer.failed }
    } else notice.value = { kind: 'done', text: done, action: offer.done }
  } catch (error) {
    if (controller.signal.aborted) problem(t.value.stopped)
    else problem(explainError(error))
  } finally {
    job.value = null
    await refresh()
  }
}

async function canChange(folder: Folder | null): Promise<boolean> {
  if (!folder) return false
  try {
    if (await folder.allowChanges()) return true
    problem(t.value.allowChanges(folder.name))
  } catch (error) {
    problem(explainError(error))
  }
  return false
}

const count = (items: Entry[]) => (items.length === 1 ? items[0]!.name : t.value.items(items.length))

async function createFolder() {
  const folder = here.value
  if (!folder) return
  const taken = new NameSet(await folder.names())
  const name = await ask({
    title: t.value.newFolder,
    confirm: t.value.createFolder,
    input: {
      label: t.value.name,
      check: (value) => nameProblem(value) ?? (taken.has(value) ? t.value.nameTaken : null),
    },
  })
  if (name === null || !(await canChange(folder))) return
  const level = container.value
  await runJob(t.value.creatingFolder, t.value.created(name), async () => {
    await folder.createFolder(name)
    markChanged(level)
    return []
  })
}

async function addEntries(added: Entry[]) {
  const folder = here.value
  if (!folder || !added.length || !(await canChange(folder))) return
  const level = container.value
  await runJob(t.value.addingFiles, t.value.added(count(added)), (options) => {
    markChanged(level)
    return copyEntries(added, folder, options)
  })
}

async function rename(entry: Entry) {
  const folder = here.value
  if (!folder || !(await mayCloseEditor())) return
  opened.value = null
  const taken = new NameSet((await folder.names()).filter((name) => name !== entry.name))
  const name = await ask({
    title: t.value.renameTitle(entry.name),
    confirm: t.value.rename,
    input: {
      label: t.value.newName,
      value: entry.name,
      check: (value) => nameProblem(value) ?? (taken.has(value) ? t.value.nameTaken : null),
    },
  })
  if (name === null || name === entry.name) return
  if (!(await unlocked(archive.value)) || !(await canChange(folder))) return
  const edited = undownloadedIn([entry])
  const [oldKey, newKey] = [uploadKey(entry.name), uploadKey(name)]
  undownloaded.value = new Set([
    ...without(undownloaded.value, ...edited),
    ...edited.map((key) => newKey + key.slice(oldKey.length)),
  ])
  const level = container.value
  await runJob(t.value.renaming, t.value.renamed(name), (options) => {
    markChanged(level)
    return renameEntry(entry, name, folder, options)
  })
}

/**
 * Moves items to a folder for deleted files, so this can be undone. Deletes for good when
 * asked to, or when the items are already in that folder.
 */
async function remove(
  items: Entry[],
  forGood = false,
  folder = here.value,
  level = container.value,
) {
  if (!folder || !items.length || !(await mayCloseEditor())) return
  const onDisk = folder instanceof DiskFolder
  const permanent = onDisk && (forGood || inTrash.value || items.some((item) => item.name === TRASH))
  if (permanent) {
    const answer = await ask({
      title: t.value.deleteTitle(count(items)),
      body: t.value.deleteFromDisk,
      list: items.length > 1 ? items.slice(0, SHOWN_NAMES).map(({ name }) => ({ name, text: '' })) : [],
      more: items.length - SHOWN_NAMES,
      confirm: t.value.deleteForGood,
      danger: true,
    })
    if (answer === null) return
  }
  if (!(await canChange(folder))) return
  if (folder === here.value && items.some((item) => item.name === opened.value?.name)) {
    opened.value = null
  }
  const edited = onDisk ? [] : undownloadedIn(items)
  undownloaded.value = without(undownloaded.value, ...edited)

  if (permanent) {
    await runJob(t.value.deleting, t.value.deleted(count(items)), (options) =>
      deleteEntries(items, folder, options),
    )
    return
  }

  /** Only what could not be deleted, even when something else is open or selected by then. */
  const removeRest = async () => {
    const names = new Set(await folder.names())
    await remove(items.filter((item) => names.has(item.name)), true, folder, level)
  }
  const trash = onDisk ? new DiskTrash(folder.root) : new MemoryTrash()
  const undo = () =>
    runJob(t.value.restoring, t.value.restored(count(items)), async (options) => {
      const failures = await trash.restore(folder, options)
      undownloaded.value = new Set([...undownloaded.value, ...edited])
      return failures
    })
  await runJob(
    t.value.deleting,
    onDisk ? t.value.movedToTrash(count(items), TRASH) : t.value.deleted(count(items)),
    (options) => {
      markChanged(level)
      return trash.take(items, folder, options)
    },
    {
      done: { label: t.value.undo, run: undo },
      // For example when there is no room for a copy.
      failed: onDisk ? { label: t.value.deleteForGood, run: removeRest } : undefined,
    },
  )
}

/** `level` is the zip or location that `target` belongs to. */
async function transfer(action: 'copy' | 'move', items: Entry[], target: Folder, level: Level) {
  const source = here.value
  if (!source || !(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  if (archive.value && target instanceof DiskFolder && !(await acceptsRisks(items))) return
  if (!(await canChange(target)) || (action === 'move' && !(await canChange(source)))) return
  opened.value = null
  if (action === 'move') {
    await runJob(t.value.moving, t.value.moved(count(items), target.name), (options) => {
      markChanged(level)
      return moveEntries(items, source, target, options)
    })
  } else {
    await runJob(t.value.copying, t.value.copied(count(items), target.name), (options) => {
      markChanged(level)
      return copyEntries(items, target, options)
    })
  }
}

const SHOWN_NAMES = 8

/** Warns before suspicious files are put on this PC. */
async function acceptsRisks(items: Entry[]): Promise<boolean> {
  const findings = await findRisks(items, true).catch(() => [])
  if (!findings.length) return true
  const shown = findings.slice(0, SHOWN_NAMES)
  const answer = await ask({
    title: t.value.risksTitle(findings.length),
    body: t.value.risksBody,
    list: shown.map(({ path, risk }) => ({ name: path, text: t.value.risks[risk.reason](risk.actual) })),
    more: findings.length - shown.length,
    confirm: t.value.continueAnyway,
    danger: true,
  })
  return answer !== null
}

/** Unpacks an archive into a new folder named after it. */
async function extract(entry: FileEntry | null, target: Folder, level: Level) {
  if (!(await unlocked(archive.value))) return
  const zip = entry ? await readArchive(entry) : archive.value
  if (!zip || !(await unlocked(zip)) || !(await acceptsRisks(await zip.root.list())) || !(await canChange(target))) return
  const folderName = zip.baseName || t.value.extractedFolder
  await runJob(t.value.extracting, t.value.extracted(folderName), (options) => {
    markChanged(level)
    const folder: Entry = { kind: 'directory', name: folderName, open: async () => zip.root }
    return copyEntries([folder], target, options)
  })
}

/** Writes a new or changed zip. In memory it may not depend on its sources, so build it first. */
const putZip = async (folder: Folder, name: string, zip: FileEntry, signal?: AbortSignal) =>
  folder.put(name, folder instanceof MemoryFolder ? fileEntry(await zip.read(signal)) : zip, signal)

async function createZip(items: Entry[]) {
  const folder = here.value
  if (!folder || !items.length || !(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  const taken = new NameSet(await folder.names())
  const only = items.length === 1 ? items[0]!.name.replace(/\.\w+$/, '') : folder.name.replace(/\.zip$/i, '')
  const withEnding = (name: string) => (/\.zip$/i.test(name) ? name : `${name}.zip`)
  const answer = await ask({
    title: t.value.createZip,
    confirm: t.value.createZip,
    input: {
      label: t.value.name,
      value: new NameSet(await folder.names()).claim(`${only}.zip`),
      check: (value) =>
        nameProblem(value) ?? (taken.has(withEnding(value)) ? t.value.nameTaken : null),
    },
  })
  if (answer === null || !(await canChange(folder))) return
  const name = withEnding(answer)
  const level = container.value
  await runJob(t.value.creatingZip, t.value.created(name), async ({ signal, onProgress }) => {
    onProgress?.({ name, files: 0 })
    await putZip(folder, name, zipFile(name, items), signal)
    markChanged(level)
    return []
  })
}

const withPdfEnding = (name: string) => (/\.pdf$/i.test(name) ? name : `${name}.pdf`)

/** Returns why a new PDF can't have this name here, or null when it can. */
const newPdfProblem = (name: string, taken: NameSet) =>
  nameProblem(name) ?? (taken.has(withPdfEnding(name)) ? t.value.nameTaken : null)

/** Puts a new PDF in the open folder. */
async function addPdf(typed: string, make: (name: string, options: JobOptions) => Promise<File>) {
  const folder = here.value
  if (!folder || !(await canChange(folder))) return
  const name = withPdfEnding(typed)
  const level = container.value
  const uploadName = !archive.value && !current.value?.onDisk ? uploadKey(name) : null
  await runJob(t.value.creatingPdf, t.value.created(name), async (options) => {
    try {
      await folder.put(name, fileEntry(await make(name, options)), options.signal)
    } catch (error) {
      if (error instanceof PdfError && error.file) return [{ name: error.file, reason: explainError(error) }]
      throw error
    }
    markChanged(level)
    if (uploadName) undownloaded.value = new Set([...undownloaded.value, uploadName])
    return []
  })
}

/** Makes one PDF from PDFs and images, in this order. */
async function combinePdfs(items: FileEntry[], name: string) {
  if (!(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  await addPdf(name, (fullName, options) => combine(items, fullName, options))
}

/** Asks for a name, and saves a PDF made from the open file next to it. */
async function savePdfCopy(base: string, suffix: string, make: (name: string) => Promise<File>) {
  const folder = here.value
  if (!folder) return
  const names = await folder.names()
  const taken = new NameSet(names)
  const name = await ask({
    title: t.value.extractPages,
    confirm: t.value.save,
    input: {
      label: t.value.name,
      value: new NameSet(names).claimBounded(base, suffix, '.pdf'),
      check: (value) => newPdfProblem(value, taken),
    },
  })
  if (name !== null) await addPdf(name, make)
}

/** Saved versions that the editor already shows. */
const justSaved = new WeakSet<FileEntry>()
/** True once for each saved version, when it takes the place of the old one. */
const isJustSaved = (entry: FileEntry) => justSaved.delete(entry)

async function saveFile(file: File) {
  const folder = here.value
  const entry = opened.value
  const name = entry?.name
  const level = container.value
  const uploadName = !archive.value && !current.value?.onDisk && name ? uploadKey(name) : null
  if (!folder || !name || !(await canChange(folder))) return false
  try {
    await folder.put(name, fileEntry(file))
  } catch (error) {
    problem(t.value.cantSave(name, explainError(error)))
    return false
  }
  if (opened.value === entry) editorChanged.value = false
  markChanged(level)
  if (uploadName) undownloaded.value = new Set([...undownloaded.value, uploadName])
  notice.value = { kind: 'done', text: t.value.saved(name) }
  await refresh()
  // Point at the saved version, so a download or copy doesn't use the old contents.
  // Something else may be open by now.
  if (here.value !== folder || opened.value !== entry) return true
  const saved = entries.value.find((item) => item.name === name)
  if (saved?.kind === 'file') {
    justSaved.add(saved)
    opened.value = saved
  }
  return true
}

/** Writes the edits back into the zip file itself, in the folder that holds it. */
async function saveZip() {
  const zip = archive.value
  if (!zip || !(await mayCloseEditor()) || !(await unlocked(zip))) return
  const before = path.value
  const index = before.findIndex((level) => level.archive === zip)
  const parent = before[index - 1]!.folder
  if (!(await canChange(parent))) return
  const outer = before.slice(0, index).findLast((level) => level.archive) ?? null
  const inside = before.slice(index + 1).map((level) => level.folder.name)
  const isUpload = !outer && !current.value?.onDisk

  // Other archives can't be written, so those become a new zip next to the original.
  const name = zip.isZip
    ? zip.name
    : new NameSet(await parent.names()).claim(`${zip.baseName}.zip`)

  await runJob(t.value.savingZip, t.value.saved(name), async ({ signal }) => {
    await putZip(parent, name, await zip.toFile(name), signal)
    changedZips.value = without(changedZips.value, zip)
    markChanged(outer)

    // The old contents point at the replaced file, so continue in the new one.
    const saved = (await parent.list()).find((item) => item.name === name) as FileEntry
    const file = await saved.read()
    const fresh = await openArchive(file, name)
    fresh.unlockLike(zip)
    const levels: Level[] = [...before.slice(0, index), { folder: fresh.root, archive: fresh }]
    for (const depth of inside.keys()) {
      levels.push({ folder: fresh.root.descend(inside.slice(0, depth + 1)) })
    }
    if (path.value === before) await show(levels)
    if (isUpload) download(new File([file], name))
    return []
  })
}

/** Sends items to the browser's download folder. Several items become one zip. */
async function downloadItems(items: Entry[]) {
  if (!items.length || !(await unlocked(archive.value))) return
  if (archive.value && !(await acceptsRisks(items))) return
  const only = items.length === 1 ? items[0]! : null
  const downloaded = undownloadedIn(items)
  const zipName = `${only?.name ?? here.value?.name.replace(/\.zip$/i, '') ?? t.value.downloadName}.zip`
  await runJob(t.value.preparingDownload, t.value.downloading(count(items)), async ({ signal }) => {
    const entry = only?.kind === 'file' ? only : zipFile(zipName, items)
    const file = await entry.read(signal)
    download(new File([file], entry.name, { type: 'application/octet-stream' }))
    undownloaded.value = without(undownloaded.value, ...downloaded)
    return []
  })
}

export const useFiles = () => ({
  locations, current, path, entries, loading, selected, opened, job, notice, editorChanged,
  here, archive, archiveChanged, container, selection, unsaved, supportsDisk, inTrash, archiveRisks,
  refresh, goTo, goUp, open, openResult, closeFile, mayCloseEditor,
  restoreLocations, addDiskFolder, removeLocation, openUploads, openFolderCopy,
  createFolder, addEntries, rename, remove, transfer, extract, createZip, combinePdfs, newPdfProblem, savePdfCopy, saveFile, isJustSaved, saveZip, downloadItems,
})

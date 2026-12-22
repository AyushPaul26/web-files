import { File as NodeFile } from 'node:buffer'
import { PDFDocument } from 'pdf-lib'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useDialogs } from '@/composables/useDialogs'
import { useFiles } from '@/composables/useFiles'
import { currentLanguage, t } from '@/i18n'
import { fileEntry, MemoryFolder } from '@/lib/folders'
import PdfEditor from '../PdfEditor.vue'

vi.mock('@/lib/pdfPages', () => ({
  openPages: async () => ({ count: 250, close: () => {} }),
}))

vi.mock('@/lib/pdf', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/pdf')>(),
  checkPdf: async () => ({ signed: false }),
}))

const { question } = useDialogs()
const { goTo, job, notice } = useFiles()
const oddPages = Array.from({ length: 125 }, (_, index) => index * 2 + 1).join(', ')

async function suggest(fileName: string, range: string, existing: string[] = []) {
  const folder = new MemoryFolder('PDF fixture')
  for (const name of existing) await folder.put(name, fileEntry(new File([], name)))
  await goTo({ id: 'fixture', name: 'PDF fixture', folder, onDisk: false })

  const wrapper = shallowMount(PdfEditor, {
    props: { file: new File([], fileName, { type: 'application/pdf' }), saving: false },
  })
  try {
    await flushPromises()
    await wrapper.get(`button[aria-label="${t.value.extractPages}"]`).trigger('click')
    await wrapper.get('form.extract input').setValue(range)
    await wrapper.get('form.extract').trigger('submit')
    await flushPromises()

    const input = question.value?.input
    expect(input?.value).toBeTypeOf('string')
    const suggested = input!.value!
    expect(await input!.check!(suggested)).toBeNull()
    return suggested
  } finally {
    question.value?.answer(null)
    await flushPromises()
    wrapper.unmount()
  }
}

afterEach(() => {
  currentLanguage.value = 'en'
})

describe('PDF extracted page filenames', () => {
  it('keeps a short selection in the suggested name', async () => {
    currentLanguage.value = 'en'
    expect(await suggest('x.pdf', '1-3, 5')).toBe('x - pages 1-3, 5.pdf')
  })

  it('summarizes many separate pages in a name the save dialog accepts', async () => {
    currentLanguage.value = 'en'
    expect(await suggest('x.pdf', oddPages)).toBe('x - 125 pages.pdf')
  })

  it.each([
    ['nl', 'x - 125 pagina’s.pdf'],
    ['fr', 'x - 125 pages.pdf'],
    ['de', 'x - 125 Seiten.pdf'],
  ] as const)('uses the selected language for long selections (%s)', async (language, expected) => {
    currentLanguage.value = language
    expect(await suggest('x.pdf', oddPages)).toBe(expected)
  })

  it('repairs a forbidden character in the copied basename without changing validation', async () => {
    currentLanguage.value = 'en'
    expect(await suggest('a:b.pdf', '1')).toBe('a_b - pages 1.pdf')
  })

  it('keeps the extension and page description even for a maximum-length original filename', async () => {
    currentLanguage.value = 'en'
    const name = await suggest(`${'x'.repeat(251)}.pdf`, '1')
    expect(name).toBe(`${'x'.repeat(255 - ' - pages 1.pdf'.length)} - pages 1.pdf`)
  })

  it('reserves room for a duplicate number without losing the page description', async () => {
    currentLanguage.value = 'en'
    const suffix = ' - pages 1.pdf'
    const original = `${'x'.repeat(255 - suffix.length)}.pdf`
    const collision = `${'x'.repeat(255 - suffix.length)}${suffix}`
    const name = await suggest(original, '1', [collision])
    expect(name).toBe(`${'x'.repeat(255 - ' - pages 1 (2).pdf'.length)} - pages 1 (2).pdf`)
  })

  it('saves the selected pages with a new name without replacing an existing file', async () => {
    currentLanguage.value = 'en'
    vi.stubGlobal('File', NodeFile)

    const doc = await PDFDocument.create()
    for (let page = 0; page < 250; page++) doc.addPage([100 + page, 200])
    const bytes = Uint8Array.from(await doc.save())
    const file = new File([bytes], 'x.pdf', { type: 'application/pdf' })
    // The Node File implementation returns an ArrayBuffer from another jsdom realm.
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer })
    expect((await PDFDocument.load(await file.arrayBuffer())).getPageCount()).toBe(250)
    const folder = new MemoryFolder('PDF fixture')
    const collision = 'x - 125 pages.pdf'
    await folder.put(collision, fileEntry(new File(['keep this file'], collision)))
    await goTo({ id: 'fixture', name: 'PDF fixture', folder, onDisk: false })

    const wrapper = shallowMount(PdfEditor, { props: { file, saving: false } })
    try {
      await flushPromises()
      await wrapper.get(`button[aria-label="${t.value.extractPages}"]`).trigger('click')
      await wrapper.get('form.extract input').setValue(oddPages)
      await wrapper.get('form.extract').trigger('submit')
      await flushPromises()

      const dialog = question.value!
      const name = dialog.input!.value!
      expect(name).toBe('x - 125 pages (2).pdf')
      expect(await dialog.input!.check!(name)).toBeNull()
      dialog.answer(name)

      await vi.waitFor(() => {
        expect(job.value).toBeNull()
        expect(notice.value).not.toBeNull()
      }, { timeout: 15_000 })
      expect(notice.value?.kind, notice.value?.text).toBe('done')
      expect(await folder.names()).toContain(name)
      const entries = await folder.list()
      const saved = entries.find((entry) => entry.name === name)
      const existing = entries.find((entry) => entry.name === collision)
      expect(saved?.kind).toBe('file')
      expect(existing?.kind).toBe('file')
      if (saved?.kind !== 'file' || existing?.kind !== 'file') throw new Error('missing file')
      expect(await (await existing.read()).text()).toBe('keep this file')
      const extracted = await PDFDocument.load(new Uint8Array(await (await saved.read()).arrayBuffer()))
      expect(extracted.getPageCount()).toBe(125)
      expect(extracted.getPage(0).getWidth()).toBe(100)
      expect(extracted.getPage(124).getWidth()).toBe(348)
    } finally {
      question.value?.answer(null)
      await flushPromises()
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  }, 30_000)

  it('does not cut a Unicode character in half when shortening the original name', async () => {
    currentLanguage.value = 'en'
    const suffix = ' - pages 1.pdf'
    const prefix = 'x'.repeat(255 - suffix.length - 1)
    const name = await suggest(`${prefix}😀more.pdf`, '1')
    expect(name).toBe(`${prefix}${suffix}`)
  })
})

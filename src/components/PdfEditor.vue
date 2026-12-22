<script setup lang="ts">
import { ArrowLeft, ArrowRight, FileOutput, PenLine, RotateCcw, RotateCw, Save, Trash2, Undo2 } from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useDialogs } from '@/composables/useDialogs'
import { useFiles } from '@/composables/useFiles'
import { t } from '@/i18n'
import { splitName } from '@/lib/names'
import { explainError } from '@/lib/operations'
import {
  changePages, checkPdf, extractPages, formatPages, moveItems, parsePages, quarterTurns,
  type PageChoice, type Stamp,
} from '@/lib/pdf'
import { openPages, type PdfPages } from '@/lib/pdfPages'
import PdfPage from './PdfPage.vue'
import PdfStamp from './PdfStamp.vue'

const THUMBNAIL_WIDTH = 280

const props = defineProps<{ file: File; saving: boolean }>()
const emit = defineEmits<{ change: [changed: boolean]; save: [file: File] }>()
const { ask } = useDialogs()
const { savePdfCopy } = useFiles()

const pdf = shallowRef<PdfPages | null>(null)
const choices = shallowRef<PageChoice[]>([])
/** The pages in the original file that are selected, so a selection survives moving. */
const selected = shallowRef<ReadonlySet<number>>(new Set())
const stamps = shallowRef<Stamp[]>([])
const stamping = ref<number | null>(null)
const range = ref<string | null>(null)
const rangeProblem = ref(false)
/** A function, so the message follows the language. */
const problem = shallowRef<(() => string) | null>(null)
const building = ref(false)
let signed = false
let active = true

const original = () => Array.from({ length: pdf.value?.count ?? 0 }, (_, index) => ({ index, turn: 0 }))
const isSelected = ({ index }: PageChoice) => selected.value.has(index)
const positions = computed(() =>
  choices.value.flatMap((choice, position) => (isSelected(choice) ? [position] : [])),
)
const changed = computed(
  () =>
    stamps.value.length > 0 ||
    choices.value.length !== (pdf.value?.count ?? 0) ||
    choices.value.some(({ index, turn }, position) => index !== position || turn !== 0),
)
watch(changed, (value) => emit('change', value))

const stampedPosition = computed(() => choices.value.findIndex(({ index }) => index === stamping.value))
const pageStamps = computed({
  get: () => stamps.value.filter(({ page }) => page === stamping.value),
  set: (next) => (stamps.value = [...stamps.value.filter(({ page }) => page !== stamping.value), ...next]),
})

onMounted(async () => {
  try {
    signed = (await checkPdf(props.file)).signed
    const opened = await openPages(props.file)
    if (!active) return opened.close()
    pdf.value = opened
    choices.value = original()
  } catch (error) {
    problem.value = () => explainError(error)
  }
})
onBeforeUnmount(() => {
  active = false
  pdf.value?.close()
})

function toggle(index: number) {
  const next = new Set(selected.value)
  if (!next.delete(index)) next.add(index)
  selected.value = next
}

function rotate(direction: 1 | -1) {
  choices.value = choices.value.map((choice) =>
    isSelected(choice) ? { ...choice, turn: quarterTurns(choice.turn + direction) } : choice,
  )
}

function remove() {
  choices.value = choices.value.filter((choice) => !isSelected(choice))
  const kept = new Set(choices.value.map(({ index }) => index))
  stamps.value = stamps.value.filter(({ page }) => kept.has(page))
  selected.value = new Set()
}

const moveSelected = (position: number) => (choices.value = moveItems(choices.value, isSelected, position))
const moveEarlier = () => moveSelected(Math.max(0, positions.value[0]! - 1))
const moveLater = () => moveSelected(Math.min(choices.value.length, positions.value.at(-1)! + 2))

// --- Dragging ------------------------------------------------------------

const dragged = ref<number | null>(null)
/** Where the dragged pages would go. */
const target = ref<number | null>(null)

function startDrag(event: DragEvent, index: number) {
  dragged.value = index
  event.dataTransfer!.effectAllowed = 'move'
  // Firefox only starts dragging when there is some data.
  event.dataTransfer!.setData('text/plain', '')
}

function dragOver(event: DragEvent, position: number) {
  if (dragged.value === null) return
  event.preventDefault()
  const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect()
  target.value = event.clientX > left + width / 2 ? position + 1 : position
}

function endDrag(moves: boolean) {
  const index = dragged.value
  if (moves && index !== null && target.value !== null) {
    // Dragging a selected page takes the whole selection along.
    const isMoving = selected.value.has(index) ? isSelected : (choice: PageChoice) => choice.index === index
    choices.value = moveItems(choices.value, isMoving, target.value)
  }
  dragged.value = null
  target.value = null
}

// --- Saving --------------------------------------------------------------

function startOver() {
  choices.value = original()
  stamps.value = []
  selected.value = new Set()
  problem.value = null
}

function toggleExtract() {
  range.value = range.value === null ? formatPages(positions.value) : null
  rangeProblem.value = false
}

async function extract() {
  const chosen = parsePages(range.value ?? '', choices.value.length)
  rangeProblem.value = !chosen
  if (!chosen) return
  const pages = chosen.map((position) => choices.value[position]!)
  const pageRange = formatPages(chosen)
  const suffix = t.value.extractedSuffix(pageRange.length > 40 ? chosen.length : pageRange)
  await savePdfCopy(splitName(props.file.name).base, suffix, (name) => extractPages(props.file, name, pages, stamps.value))
}

async function mayBreakSignature() {
  if (!signed) return true
  const answer = await ask({
    title: t.value.signedTitle,
    body: t.value.signedBody,
    confirm: t.value.saveAnyway,
    danger: true,
  })
  return answer !== null
}

async function save() {
  if (!(await mayBreakSignature())) return
  building.value = true
  problem.value = null
  try {
    emit('save', await changePages(props.file, props.file.name, choices.value, stamps.value))
  } catch (error) {
    problem.value = () => explainError(error)
  } finally {
    building.value = false
  }
}
</script>

<template>
  <div class="editor" :inert="building">
    <p v-if="problem" class="problem" role="alert">{{ problem() }}</p>
    <p v-else-if="!pdf" class="help" role="status">{{ t.loadingPreview }}</p>

    <PdfStamp
      v-if="pdf && stamping !== null"
      v-model="pageStamps"
      :pages="pdf"
      :index="stamping"
      :turn="choices[stampedPosition]!.turn"
      :number="stampedPosition + 1"
      @done="stamping = null"
    />

    <template v-else-if="pdf">
      <p class="help" aria-live="polite">{{ positions.length ? t.pagesSelected(positions.length) : t.pagesHelp }}</p>
      <ol class="pages" :aria-label="t.pages">
        <li
          v-for="(choice, position) in choices"
          :key="choice.index"
          :class="{ dragged: dragged === choice.index, before: target === position, after: target === choices.length && position === choices.length - 1 }"
          draggable="true"
          @dragstart="startDrag($event, choice.index)"
          @dragover="dragOver($event, position)"
          @drop.prevent="endDrag(true)"
          @dragend="endDrag(false)"
        >
          <button type="button" :aria-pressed="isSelected(choice)" :aria-label="t.page(position + 1)" @click="toggle(choice.index)">
            <span class="thumbnail">
              <PdfPage
                class="sheet"
                :pages="pdf"
                :index="choice.index"
                :turn="choice.turn"
                :width="THUMBNAIL_WIDTH"
                :stamps="stamps.filter(({ page }) => page === choice.index)"
                :label="t.page(position + 1)"
              />
            </span>
            {{ position + 1 }}
          </button>
        </li>
      </ol>

      <form v-if="range !== null" class="extract" @submit.prevent="extract">
        <label>
          {{ t.extractRange }}
          <input v-model="range" class="field" autocomplete="off" :aria-invalid="rangeProblem" @input="rangeProblem = false" />
        </label>
        <button class="button primary">{{ t.save }}</button>
        <p class="problem" role="alert">{{ rangeProblem ? t.extractRangeWrong(choices.length) : '' }}</p>
      </form>

      <footer>
        <button type="button" class="icon-button" :title="t.rotateLeft" :aria-label="t.rotateLeft" :disabled="!positions.length" @click="rotate(-1)">
          <RotateCcw aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.rotateRight" :aria-label="t.rotateRight" :disabled="!positions.length" @click="rotate(1)">
          <RotateCw aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.moveEarlier" :aria-label="t.moveEarlier" :disabled="!positions.length" @click="moveEarlier">
          <ArrowLeft aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.moveLater" :aria-label="t.moveLater" :disabled="!positions.length" @click="moveLater">
          <ArrowRight aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.deletePages" :aria-label="t.deletePages" :disabled="!positions.length || positions.length === choices.length" @click="remove">
          <Trash2 aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.addToPage" :aria-label="t.addToPage" :disabled="positions.length !== 1" @click="stamping = choices[positions[0]!]!.index">
          <PenLine aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.extractPages" :aria-label="t.extractPages" :aria-pressed="range !== null" @click="toggleExtract">
          <FileOutput aria-hidden="true" />
        </button>
        <button type="button" class="icon-button" :title="t.startOver" :aria-label="t.startOver" :disabled="!changed" @click="startOver">
          <Undo2 aria-hidden="true" />
        </button>
        <button type="button" class="button primary" :disabled="!changed || saving || building" @click="save">
          <Save aria-hidden="true" />{{ t.save }}
        </button>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.editor {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.help,
.problem {
  padding: 0 1rem 0.75rem;
}

.help {
  color: var(--muted);
}

.problem {
  color: var(--danger);
}

.pages {
  display: grid;
  flex: 1;
  grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
  align-content: start;
  gap: 0.5rem;
  min-height: 8rem;
  padding: 0.25rem 1rem 1rem;
  overflow: auto;
}

li {
  position: relative;
}

.dragged {
  opacity: 0.5;
}

.before::before,
.after::after {
  position: absolute;
  z-index: 1;
  inset-block: 0;
  width: 3px;
  border-radius: 2px;
  background: var(--accent);
  content: '';
}

.before::before {
  left: calc(-0.25rem - 1.5px);
}

.after::after {
  right: calc(-0.25rem - 1.5px);
}

li button {
  display: grid;
  gap: 0.375rem;
  justify-items: center;
  width: 100%;
  padding: 0.5rem;
  border: 0;
  border-radius: var(--radius);
  background: none;
  font-variant-numeric: tabular-nums;
}

li button:hover {
  background: var(--hover);
}

.thumbnail {
  display: grid;
  place-items: center;
  width: 100%;
  height: 9.5rem;
  container-type: size;
}

.sheet {
  width: min(100cqw, 100cqh * var(--ratio));
}

li [aria-pressed='true'] {
  background: var(--selected);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.extract {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0 0.5rem;
  padding: 0.625rem 1rem 0;
  border-block-start: 1px solid var(--line);
}

.extract label {
  flex: 1 1 8rem;
}

.extract .problem {
  flex-basis: 100%;
  min-height: 1.45em;
  padding: 0.25rem 0;
}

footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.125rem;
  padding: 0.625rem 1rem 0.625rem 0.5rem;
  border-block-start: 1px solid var(--line);
}

footer .primary {
  margin-inline-start: auto;
}

footer [aria-pressed='true'] {
  background: var(--selected);
  color: var(--text);
}
</style>

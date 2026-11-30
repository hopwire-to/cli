import { onBeforeUnmount, ref } from 'vue'

/** Copies text to the clipboard and reports for a moment that it did. */
export function useCopy() {
    const copied = ref(false)
    let timer: ReturnType<typeof setTimeout> | undefined

    async function copy(text: string): Promise<void> {
        try {
            await navigator.clipboard.writeText(text)
        } catch {
            return
        }
        copied.value = true
        clearTimeout(timer)
        timer = setTimeout(() => {
            copied.value = false
        }, 1500)
    }

    onBeforeUnmount(() => clearTimeout(timer))

    return { copied, copy }
}

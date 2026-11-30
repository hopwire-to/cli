import { ref, watch } from 'vue'

export type Theme = 'light' | 'dark'

const STORAGE_KEY = 'hopwire-inspector-theme'

function storedTheme(): Theme {
    try {
        return localStorage.getItem(STORAGE_KEY) === 'light' ? 'light' : 'dark'
    } catch {
        return 'dark'
    }
}

const theme = ref<Theme>(storedTheme())

watch(
    theme,
    (value) => {
        document.documentElement.classList.toggle('dark', value === 'dark')
        try {
            localStorage.setItem(STORAGE_KEY, value)
        } catch {
            // Storage can be blocked; the choice then lasts until the page is closed
        }
    },
    { immediate: true }
)

/** Dark is the default; the choice is kept in this browser. */
export function useTheme() {
    function toggleTheme(): void {
        theme.value = theme.value === 'dark' ? 'light' : 'dark'
    }

    return { theme, toggleTheme }
}

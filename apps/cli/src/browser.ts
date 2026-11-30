import { spawn } from 'node:child_process'

/**
 * Opens a web page in the user's browser for `hopwire login`, with the opener of the operating system: open on macOS,
 * the URL handler on Windows, xdg-open elsewhere. Says whether it tried: not over SSH or without a display, where the
 * page would open on another screen or nowhere. A failure to open is ignored; the URL is printed either way. The URL
 * is passed as one argument, never through a shell.
 */
export function openBrowser(
    url: string,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): boolean {
    if (!/^https?:\/\//.test(url)) {
        return false
    }
    const display = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
    if (env.SSH_CONNECTION && !display) {
        return false
    }
    let command: string
    let args: string[]
    if (platform === 'darwin') {
        command = 'open'
        args = [url]
    } else if (platform === 'win32') {
        command = 'rundll32'
        args = ['url.dll,FileProtocolHandler', url]
    } else {
        if (!display) {
            return false
        }
        command = 'xdg-open'
        args = [url]
    }
    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true })
        child.on('error', () => {})
        child.unref()
        return true
    } catch {
        return false
    }
}

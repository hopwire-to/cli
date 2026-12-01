import {
    DEFAULT_CONTROL_PLANE_URL,
    DEFAULT_PROFILE,
    accountFile,
    isApiToken,
    listProfiles,
    profileName,
    readControlPlaneUrl,
    removeAccount,
    useProfile,
    writeAccount,
    type AccountRef,
} from '../account.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { HopwireError, TemporaryError } from '../errors.js'
import { LOGIN_NEXT, printable } from '../output.js'

export interface LoginOptions {
    dataDir: string
    /** --profile or HOPWIRE_PROFILE: the profile to store the login in; null takes the current one, else `default` */
    profile?: string | null
    /** --api: origin of the control plane; null takes the one of an earlier login, else DEFAULT_CONTROL_PLANE_URL */
    apiUrl: URL | null
    /** HOPWIRE_TOKEN of the environment; with it nothing is asked and no browser is opened */
    token: string | undefined
    /** --token: ask for an API token to paste instead of signing in through the browser */
    paste?: boolean
    /** --no-browser: print the page of the browser login without opening it */
    noBrowser?: boolean
    /**
     * Asks on the terminal without showing the answer, until the signal fires; undefined when there is no terminal.
     * Without a terminal neither the prompt nor the browser login is started: it needs HOPWIRE_TOKEN
     */
    promptSecret?: (question: string, signal?: AbortSignal) => Promise<string>
    /** Opens a page in the user's browser and says whether it tried; undefined opens nothing */
    openBrowser?: (url: string) => boolean
    /** Waits between two questions of the browser login; a test passes one that does not wait */
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>
    print: (line: string) => void
    /** Stops a login that waits for the control plane or the user */
    signal?: AbortSignal
}

/**
 * `hopwire login`: gets an API token, asks the control plane whose it is, and stores it with the URL of the control
 * plane in config.json of the data directory (mode 0600). The token comes from HOPWIRE_TOKEN, else from a hidden
 * prompt with --token, else from the browser login: the control plane shows a page where the user signs in, types
 * the code printed here and approves, and then hands this CLI a new token. The control plane is the one of --api,
 * else the one of an earlier login on this data directory, else the hosted one (DEFAULT_CONTROL_PLANE_URL). Nothing
 * is stored unless the control plane accepted the token. The token is never printed.
 */
export async function login(options: LoginOptions): Promise<void> {
    const ref: AccountRef = { dataDir: options.dataDir, profile: options.profile ?? null }
    const controlPlaneUrl = options.apiUrl ?? (await storedUrl(ref)) ?? new URL(DEFAULT_CONTROL_PLANE_URL)

    const fromEnv = (options.token ?? '').trim()
    const apiToken =
        fromEnv ||
        (options.paste
            ? (await ask(options.promptSecret, options.signal)).trim()
            : await browserLogin(controlPlaneUrl, options))
    if (!isApiToken(apiToken)) {
        throw new HopwireError(
            'That is not an API token: one starts with hw_ and has 43 characters; copy it from the API tokens page of the control plane right after creating it.'
        )
    }

    // Loaded only here and for a public tunnel of a logged-in user: nothing else contacts the control plane
    const { createControlPlaneClient } = await import('../control-plane-client.js')
    const { email, organisation, plan, edgeUrl } = await createControlPlaneClient({
        url: controlPlaneUrl,
        apiToken,
    }).me(options.signal)

    // The account is bound to the edge its control plane names: public tunnels need no HOPWIRE_EDGE_URL
    const profile = await profileName(ref).catch(() => options.profile ?? DEFAULT_PROFILE)
    await writeAccount({ dataDir: options.dataDir, profile }, { apiToken, controlPlaneUrl }, edgeUrl, {
        organisation: organisation?.name ?? null,
        plan,
    })
    // The address comes from another machine: nothing of it reaches the terminal as an escape sequence
    options.print(`Logged in    ${printable(email)} at ${controlPlaneUrl.origin}`)
    if (organisation !== null) {
        options.print(
            `Organisation ${printable(organisation.name)}${plan === null ? '' : ` (${plan} plan)`}; the token acts in this organisation`
        )
    }
    if (edgeUrl !== null) {
        options.print(`Edge         ${edgeUrl.origin} (public tunnels of this account go there)`)
    }
    options.print(`Token        stored in ${accountFile(options.dataDir)} (readable for this user only)`)
    options.print(
        `Profile      ${profile} (current; hopwire profiles lists them, hopwire login --profile <name> adds one)`
    )
    for (const line of LOGIN_NEXT) {
        options.print(line)
    }
}

/**
 * `hopwire logout`: removes the stored token from this machine. The URL of the control plane stays in the file, so
 * the next `hopwire login` needs no --api. The token itself stays valid at the control plane until it is revoked
 * there; the control plane is not contacted.
 */
export async function logout(options: {
    dataDir: string
    profile?: string | null
    print: (line: string) => void
}): Promise<void> {
    const file = accountFile(options.dataDir)
    const ref: AccountRef = { dataDir: options.dataDir, profile: options.profile ?? null }
    // A machine that was never logged in, or a damaged file, has no profiles to name; a damaged file goes as a whole
    const known = (await listProfiles(options.dataDir).catch(() => [])).length > 0
    const of = known ? ` of profile ${await profileName(ref)}` : ''
    if (await removeAccount(ref)) {
        options.print(
            `Logged out   the token${of} was removed from ${file}; it stays valid until you revoke it on the API tokens page of the control plane`
        )
    } else {
        options.print(`Logged out   no token${of} was stored in ${file}`)
    }
}

/**
 * `hopwire profiles`: the logins of this data directory, one line each, with the organisation and plan the control
 * plane named at login. Nothing is contacted; the token is never printed.
 */
export async function profiles(options: { dataDir: string; print: (line: string) => void }): Promise<void> {
    const found = await listProfiles(options.dataDir)
    if (found.length === 0) {
        options.print('No profiles yet: hopwire login stores the first one (named default; --profile <name> names it)')
        return
    }
    const width = Math.max(...found.map((profile) => profile.name.length))
    for (const profile of found) {
        const organisation =
            profile.organisation === null
                ? 'organisation not known'
                : `${profile.organisation}${profile.plan === null ? '' : ` (${profile.plan} plan)`}`
        const state = profile.loggedIn ? '' : ', logged out'
        // Names of organisations come from another machine: nothing of them reaches the terminal as an escape sequence
        options.print(
            printable(
                `${profile.current ? '*' : ' '} ${profile.name.padEnd(width)}  ${organisation} at ${profile.controlPlaneUrl.origin}${state}`
            )
        )
    }
    options.print('')
    options.print('* is the current profile; hopwire use <name> switches, --profile <name> picks one for one command')
}

/** `hopwire use <name>`: makes a profile the current one. Nothing is contacted. */
export async function use(options: { dataDir: string; name: string; print: (line: string) => void }): Promise<void> {
    if (!(await useProfile(options.dataDir, options.name))) {
        throw new HopwireError(
            `There is no profile "${options.name}" on this machine; run hopwire login --profile ${options.name} to create it, or hopwire profiles to list the ones there are.`
        )
    }
    options.print(`Profile      ${options.name} is now the current one`)
}

/** The control plane of an earlier login, logged out since or not; a damaged file counts as none, the login replaces it. */
async function storedUrl(ref: AccountRef): Promise<URL | null> {
    return readControlPlaneUrl(ref).catch((error: unknown) => {
        if (error instanceof HopwireError) {
            return null
        }
        throw error
    })
}

async function ask(promptSecret: LoginOptions['promptSecret'], signal: AbortSignal | undefined): Promise<string> {
    if (promptSecret === undefined) {
        throw noTerminal()
    }
    return promptSecret('API token (input is hidden): ', signal)
}

/** Without a terminal nobody is there to paste a token or approve a code; a script would wait in vain. */
function noTerminal(): HopwireError {
    return new HopwireError(
        'hopwire login has no terminal to ask for the API token on; pass it in the environment variable HOPWIRE_TOKEN.'
    )
}

/** Waits, until the signal fires; then rejects with the signal's reason, as everything that stops on it does. */
async function pause(ms: number, signal?: AbortSignal): Promise<void> {
    try {
        await sleep(ms, undefined, { signal })
    } catch (error) {
        signal?.throwIfAborted()
        throw error
    }
}

/** Added to the wait between two questions when the control plane says they come too often (429). */
const SLOW_DOWN_MS = 5_000
/** The longest wait between two questions */
const MAX_INTERVAL_MS = 30_000

/**
 * The browser login: the control plane starts it and names a code, the user approves that code on the page /cli-login
 * of the control plane, and the CLI asks every few seconds until it gets the new API token, the login is denied or
 * the code expires. The page is opened in the browser unless --no-browser, over SSH or without a display; its URL
 * and the code are printed either way, so it can be opened on any device.
 */
async function browserLogin(controlPlaneUrl: URL, options: LoginOptions): Promise<string> {
    if (options.promptSecret === undefined) {
        throw noTerminal()
    }
    const wait = options.wait ?? pause

    const { createLoginClient } = await import('../control-plane-client.js')
    const client = createLoginClient({ url: controlPlaneUrl })
    const started = await client.start(options.signal)
    const deadline = Date.now() + started.expiresInSeconds * 1000

    const page = new URL('/cli-login', controlPlaneUrl).href
    const minutes = Math.round(started.expiresInSeconds / 60)
    options.print(`Sign in      ${page}`)
    options.print(`Code         ${started.userCode} (type it on that page; it works for ${minutes} minutes)`)
    const opened = !options.noBrowser && (options.openBrowser?.(page) ?? false)
    options.print(
        opened
            ? 'Browser      opened; sign in if asked, type the code and approve'
            : 'Browser      not opened; open the page on any device, sign in, type the code and approve'
    )
    options.print('Waiting      for the approval (Ctrl+C stops; hopwire login --token pastes a token instead)')

    let interval = started.intervalSeconds * 1000
    while (Date.now() < deadline) {
        await wait(interval, options.signal)
        try {
            const answer = await client.poll(started.deviceCode, options.signal)
            if (answer.state === 'approved') {
                return answer.apiToken
            }
        } catch (error) {
            // Asked too often, or the control plane is out of reach for a moment: ask again, more slowly
            if (!(error instanceof TemporaryError)) {
                throw error
            }
            interval = Math.min(interval + SLOW_DOWN_MS, MAX_INTERVAL_MS)
        }
    }
    throw new HopwireError('The code expired before it was approved; run hopwire login again.')
}

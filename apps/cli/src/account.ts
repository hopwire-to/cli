import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HopwireError, errorCode } from './errors.js'
import { parseControlPlaneUrl, parseEdgeUrl } from './urls.js'

/**
 * What `hopwire login` leaves on this machine: `config.json` in the data directory with a login per named profile
 * (an API token and the URL of the control plane it was verified against) and which profile is current, readable for
 * its owner only. A user in several organisations keeps one profile per organisation and switches with `hopwire use`
 * or `--profile`. Only public mode, --team and --relay read it; reading or writing it opens no network connection.
 * Machine identity, traffic log and inspector belong to the data directory and are the same for every profile.
 *
 * `hopwire logout` takes the token of a profile out of the file and leaves the URL, so the next `hopwire login`
 * needs no --api.
 *
 * Each profile also names the edge its connect tokens go to (`edgeUrl`, see `bindEdge`): the one the control plane
 * named at login, or the one of the first public start. A new login of that profile replaces it.
 *
 * A config.json of a CLI before profiles holds one login at the top level; it is read as the profile `default` and
 * written in the new shape by the next write.
 */
export interface Account {
    /** Sent to the control plane as `Authorization: Bearer <token>`; never printed */
    apiToken: string
    /** Origin of the control plane the token belongs to */
    controlPlaneUrl: URL
}

const ACCOUNT_FILE = 'config.json'

/**
 * The hosted control plane (website and account pages on one host, decision 70 of the spec): what `hopwire login`
 * uses when neither --api nor an earlier login names one. Only `hopwire login` reads it; nothing else contacts it.
 */
export const DEFAULT_CONTROL_PLANE_URL = 'https://hopwire.to'

/** An API token of the control plane: hw_ followed by 40 base62 characters. */
const API_TOKEN_PATTERN = /^hw_[0-9A-Za-z]{40}$/

export function isApiToken(value: string): boolean {
    return API_TOKEN_PATTERN.test(value)
}

export function accountFile(dataDir: string): string {
    return path.join(dataDir, ACCOUNT_FILE)
}

/** The profile a machine has before anyone names one, and the one an older config.json is read as. */
export const DEFAULT_PROFILE = 'default'

/** A profile name: a letter or digit, then up to 31 letters, digits, - or _. */
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

export function isProfileName(value: string): boolean {
    return PROFILE_PATTERN.test(value)
}

/**
 * Which login of the data directory a command uses: the data directory alone means its current profile; with a
 * profile (--profile, HOPWIRE_PROFILE) that one. A named profile is used for this command only; `hopwire login`
 * and `hopwire use` are what change the current one.
 */
export type AccountRef = string | { dataDir: string; profile: string | null }

function dataDirOf(ref: AccountRef): string {
    return typeof ref === 'string' ? ref : ref.dataDir
}

function namedProfile(ref: AccountRef): string | null {
    return typeof ref === 'string' ? null : ref.profile
}

/** What the organisation of a profile is called and its plan, as the control plane said at login; for listing only. */
export interface ProfileDetails {
    organisation: string | null
    plan: string | null
}

/** A profile as `hopwire profiles` lists it. The API token is never part of it. */
export interface ProfileSummary extends ProfileDetails {
    name: string
    current: boolean
    loggedIn: boolean
    controlPlaneUrl: URL
    edgeUrl: URL | null
}

/** One login: the control plane, the API token while someone is logged in, and the bound edge. */
interface Stored extends ProfileDetails {
    apiToken: string | null
    controlPlaneUrl: URL
    /** Origin of the edge the connect tokens of this account go to; null until the first public start */
    edgeUrl: URL | null
}

/** What config.json holds: a login per profile and which one is current. */
interface StoredFile {
    currentProfile: string
    profiles: Map<string, Stored>
}

/** The profile a command uses: the named one, else the current one of the file, else `default`. */
function profileOf(ref: AccountRef, file: StoredFile | null): string {
    return namedProfile(ref) ?? file?.currentProfile ?? DEFAULT_PROFILE
}

/**
 * The login of the profile; null when there is none. A profile that is named but not on this machine is refused
 * with what to do, so a typo is not taken for a missing login.
 */
async function readProfile(ref: AccountRef): Promise<{ name: string; stored: Stored | null }> {
    const file = await readStored(dataDirOf(ref))
    const name = profileOf(ref, file)
    const stored = file?.profiles.get(name) ?? null
    if (stored === null && namedProfile(ref) !== null && (file?.profiles.size ?? 0) > 0) {
        throw new HopwireError(
            `There is no profile "${name}" on this machine; run hopwire login --profile ${name} to create it, or hopwire profiles to list the ones there are.`
        )
    }
    return { name, stored }
}

/** The stored account, null when nobody is logged in. A file that is not what `hopwire login` wrote is refused. */
export async function readAccount(ref: AccountRef): Promise<Account | null> {
    const { stored } = await readProfile(ref)
    return stored === null || stored.apiToken === null
        ? null
        : { apiToken: stored.apiToken, controlPlaneUrl: stored.controlPlaneUrl }
}

/**
 * The control plane of the last login of the profile, also after a logout. A profile that has none yet takes the
 * one of the current profile, so a second organisation at the same control plane needs no --api. Null when this
 * machine was never logged in. A file that is not what `hopwire login` wrote is refused.
 */
export async function readControlPlaneUrl(ref: AccountRef): Promise<URL | null> {
    const file = await readStored(dataDirOf(ref))
    if (file === null) {
        return null
    }
    const stored = file.profiles.get(profileOf(ref, file)) ?? file.profiles.get(file.currentProfile)
    return stored?.controlPlaneUrl ?? null
}

/** The name of the profile a command with this ref uses; no profile has to exist for it. */
export async function profileName(ref: AccountRef): Promise<string> {
    return profileOf(ref, await readStored(dataDirOf(ref)))
}

/** Every profile of the data directory, in the order of their names; empty before the first login. */
export async function listProfiles(dataDir: string): Promise<ProfileSummary[]> {
    const file = await readStored(dataDir)
    if (file === null) {
        return []
    }
    return [...file.profiles.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, stored]) => ({
            name,
            current: name === file.currentProfile,
            loggedIn: stored.apiToken !== null,
            controlPlaneUrl: stored.controlPlaneUrl,
            edgeUrl: stored.edgeUrl,
            organisation: stored.organisation,
            plan: stored.plan,
        }))
}

/** Makes a profile the current one. Nothing is contacted. Resolves with false when there is no such profile. */
export async function useProfile(dataDir: string, name: string): Promise<boolean> {
    const file = await readStored(dataDir)
    if (file === null || !file.profiles.has(name)) {
        return false
    }
    await writeStored(dataDir, { ...file, currentProfile: name })
    return true
}

async function readStored(dataDir: string): Promise<StoredFile | null> {
    const file = accountFile(dataDir)
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return null
        }
        throw error
    }

    const stored = parse(text)
    if (stored === null) {
        throw new HopwireError(
            `The file ${file} is damaged; run hopwire login again to replace it, or hopwire logout to remove it.`
        )
    }
    // Repairs a file that was copied or restored with wider permissions
    await chmod(file, 0o600)
    return stored
}

/**
 * Stores the account in the profile, replacing an earlier login of that profile, and makes the profile the current
 * one. Other profiles stay as they are. The file is complete and owner-only from the moment it exists. A new login
 * binds the account to the edge its control plane names; without one, the next public start binds it.
 */
export async function writeAccount(
    ref: AccountRef,
    account: Account,
    edgeUrl: URL | null = null,
    details: ProfileDetails = { organisation: null, plan: null }
): Promise<void> {
    const dataDir = dataDirOf(ref)
    let file: StoredFile | null
    try {
        file = await readStored(dataDir)
    } catch (error) {
        // A damaged file is replaced, as before profiles: the login is what repairs it
        if (!(error instanceof HopwireError)) {
            throw error
        }
        file = null
    }
    const name = profileOf(ref, file)
    const profiles = new Map(file?.profiles ?? [])
    profiles.set(name, {
        ...account,
        edgeUrl: edgeUrl === null ? null : new URL(edgeUrl.origin),
        organisation: details.organisation,
        plan: details.plan,
    })
    await writeStored(dataDir, { currentProfile: name, profiles })
}

/** The edge the logged-in account is bound to; null when nobody is logged in or no edge is bound yet. */
export async function boundEdge(ref: AccountRef): Promise<URL | null> {
    const { stored } = await readProfile(ref)
    return stored === null || stored.apiToken === null ? null : stored.edgeUrl
}

/**
 * Binds the connect tokens of the logged-in account to one edge. The first public start that uses the account
 * stores the origin of its edge; every later one gets that origin back and has to use the same edge, so a project
 * file or an environment cannot send the account's tokens (and a channel into this machine's services) to an edge
 * of its choosing. The caller of a first start passes the edge the control plane of the account names when it names
 * one (cli.ts, accountEdge). Resolves with the bound edge. A new `hopwire login` clears the binding. Each profile has
 * its own binding.
 */
export async function bindEdge(ref: AccountRef, edgeUrl: URL): Promise<URL> {
    const dataDir = dataDirOf(ref)
    const file = await readStored(dataDir)
    const name = profileOf(ref, file)
    const stored = file?.profiles.get(name) ?? null
    if (file === null || stored === null || stored.apiToken === null) {
        throw new HopwireError('This machine is not logged in; run hopwire login first.')
    }
    if (stored.edgeUrl !== null) {
        return stored.edgeUrl
    }
    const profiles = new Map(file.profiles)
    profiles.set(name, { ...stored, edgeUrl: new URL(edgeUrl.origin) })
    await writeStored(dataDir, { ...file, profiles })
    return edgeUrl
}

async function writeStored(dataDir: string, stored: StoredFile): Promise<void> {
    // A data directory that has to be created holds key material and traffic: owner only
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const file = accountFile(dataDir)
    const profiles: Record<string, unknown> = {}
    for (const [name, profile] of [...stored.profiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        profiles[name] = {
            ...(profile.apiToken === null ? {} : { apiToken: profile.apiToken }),
            controlPlaneUrl: profile.controlPlaneUrl.origin,
            ...(profile.edgeUrl === null ? {} : { edgeUrl: profile.edgeUrl.origin }),
            ...(profile.organisation === null ? {} : { organisation: profile.organisation }),
            ...(profile.plan === null ? {} : { plan: profile.plan }),
        }
    }
    const content = JSON.stringify({ currentProfile: stored.currentProfile, profiles }, null, 4)
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${content}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await rename(draft, file)
    } catch (error) {
        await unlink(draft).catch(() => {})
        throw error
    }
}

/**
 * Removes the stored API token of the profile and keeps the URL of the control plane it belonged to. A damaged file
 * is removed as a whole. Resolves with false when no token was stored in the profile.
 */
export async function removeAccount(ref: AccountRef): Promise<boolean> {
    const dataDir = dataDirOf(ref)
    let file: StoredFile | null
    try {
        file = await readStored(dataDir)
    } catch (error) {
        if (!(error instanceof HopwireError)) {
            throw error
        }
        // Damaged: whatever it holds, a token included, goes
        await unlink(accountFile(dataDir)).catch((failure: unknown) => {
            if (errorCode(failure) !== 'ENOENT') {
                throw failure
            }
        })
        return true
    }
    const name = profileOf(ref, file)
    const stored = file?.profiles.get(name) ?? null
    if (file === null || stored === null || stored.apiToken === null) {
        return false
    }
    // Written anew and renamed into place: the token is in no file any more once this resolves
    const profiles = new Map(file.profiles)
    profiles.set(name, { ...stored, apiToken: null })
    await writeStored(dataDir, { ...file, profiles })
    return true
}

/** The longest organisation or plan name kept for listing; text of the control plane, cut rather than refused. */
const DETAIL_MAX = 200

function parse(text: string): StoredFile | null {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        return null
    }
    if (!isObject(value)) {
        return null
    }
    // Written by a CLI before profiles: one login, read as the profile `default` and rewritten on the next write
    if (!('profiles' in value)) {
        const stored = parseProfile(value)
        return stored === null
            ? null
            : { currentProfile: DEFAULT_PROFILE, profiles: new Map([[DEFAULT_PROFILE, stored]]) }
    }
    if (
        !isObject(value.profiles) ||
        !('currentProfile' in value) ||
        typeof value.currentProfile !== 'string' ||
        !isProfileName(value.currentProfile)
    ) {
        return null
    }
    const profiles = new Map<string, Stored>()
    for (const [name, entry] of Object.entries(value.profiles)) {
        const stored = isProfileName(name) && isObject(entry) ? parseProfile(entry) : null
        if (stored === null) {
            return null
        }
        profiles.set(name, stored)
    }
    return { currentProfile: value.currentProfile, profiles }
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseProfile(value: Record<string, unknown>): Stored | null {
    if (typeof value.controlPlaneUrl !== 'string') {
        return null
    }
    // Without a token: logged out. With one, it has to be a token
    let apiToken: string | null = null
    if ('apiToken' in value) {
        if (typeof value.apiToken !== 'string' || !isApiToken(value.apiToken)) {
            return null
        }
        apiToken = value.apiToken
    }
    // The same rule as at login: the token only ever travels over https, or to this machine
    const controlPlaneUrl = parseControlPlaneUrl(value.controlPlaneUrl)
    if (typeof controlPlaneUrl === 'string') {
        return null
    }
    let edgeUrl: URL | null = null
    if ('edgeUrl' in value) {
        const parsed = typeof value.edgeUrl === 'string' ? parseEdgeUrl(value.edgeUrl) : 'malformed'
        if (typeof parsed === 'string') {
            return null
        }
        edgeUrl = parsed
    }
    const organisation = detail(value.organisation)
    const plan = detail(value.plan)
    if (organisation === undefined || plan === undefined) {
        return null
    }
    return { apiToken, controlPlaneUrl, edgeUrl, organisation, plan }
}

/** An optional text of the control plane; undefined when it is there but no text. */
function detail(value: unknown): string | null | undefined {
    if (value === undefined) {
        return null
    }
    return typeof value === 'string' ? value.slice(0, DETAIL_MAX) : undefined
}

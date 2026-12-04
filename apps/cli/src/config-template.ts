import { HOPWIRE_YAML_VERSION, INSPECTOR_DEFAULT_PORT } from '@hopwire/protocol'
import { basicAuthVariable } from './config.js'
import { DOCS_URL } from './output.js'

/**
 * The text of the hopwire.yaml that `hopwire init` writes (phase 13, decision 142): what was answered, and every other
 * field as a comment with its default and one line about it, in the order of hopwire.example.yaml. Rendered as text so
 * the comments stay; `hopwire init` checks it with parseConfig before it writes it.
 *
 * auth.basic is only ever written as a commented placeholder whose password is a reference to an environment variable
 * (open 46), and nothing of the account but the two URLs goes into the file.
 */

export interface TemplateService {
    name: string
    /** Origin of the local service, a loopback http URL */
    local: URL
    public: boolean
    /** Only for a public service; null serves the fixed URL of the organisation */
    subdomain: string | null
    /** Log files whose new entries are shown next to the traffic, relative to the folder of the file (phase 15) */
    logs: string[]
}

export interface TemplateAnswers {
    /** In the order they were given; at least one */
    services: TemplateService[]
    /** The edge and the control plane of the account on this machine; set exactly when a service is public */
    edgeUrl: URL | null
    controlPlaneUrl: URL | null
    share: boolean
    /** Needs share */
    team: boolean
    /** Needs share */
    allowAgents: boolean
    /** Needs share and a service with logs */
    shareLogs: boolean
}

const INDENT = '    '

export function renderConfig(answers: TemplateAnswers): string {
    const lines: string[] = [
        '# The project config of `hopwire up`, written by `hopwire init`: every local service of this project in one',
        '# file. Change it as you like; `hopwire up` refuses a field it does not know and names it by its path, for',
        '# example "services.web.local". Every field is described at',
        `# ${DOCS_URL}/hopwire-yaml`,
        '',
        '# The one version of this format.',
        `version: ${HOPWIRE_YAML_VERSION}`,
        '',
        `# The inspector shows the traffic of all services: http://127.0.0.1:<port>. Default ${INSPECTOR_DEFAULT_PORT}; 0 picks a free port.`,
        '# inspector:',
        `#     port: ${INSPECTOR_DEFAULT_PORT}`,
        '',
        '# A coding agent on this machine can read the traffic and replay it through `hopwire mcp` (on by default).',
        '# Uncomment to turn that off for every service, as --no-agent does.',
        '# agent: false',
        '',
        '# The messages of WebSockets are recorded after their handshake (on by default, up to 64 KiB per message and',
        '# 2 MB or 10,000 messages per WebSocket). Uncomment to record the handshake only, as --no-ws-capture does.',
        '# capture:',
        '#     websocket: false',
        '#     # Every request forwarded to a service carries X-Hopwire-Exchange-Id; a service that writes it into its',
        '#     # log (Log::withContext in Laravel) gets exact links between its log entries and the requests.',
        '#     logRequestId: true',
        '',
    ]

    if (answers.edgeUrl !== null && answers.controlPlaneUrl !== null) {
        lines.push(
            '# The edge that serves the public URLs and the control plane that issues their connect tokens: the ones of',
            '# the account this machine is logged in to (hopwire login). The API token stays on this machine.',
            'edge:',
            `${INDENT}url: ${answers.edgeUrl.origin}`,
            'controlPlane:',
            `${INDENT}url: ${answers.controlPlaneUrl.origin}`,
            ''
        )
    } else {
        lines.push(
            '# Public URLs (public: true on a service) need an account: run `hopwire login`, then write the edge and the',
            '# control plane of the account here, or remove this file and run `hopwire init` again.',
            '# edge:',
            '#     url: wss://<the edge of your account>',
            '# controlPlane:',
            '#     url: https://hopwire.to',
            ''
        )
    }

    lines.push(
        '# Private mode: direct P2P with teammates, no account, no servers of ours.',
        'p2p:',
        `${INDENT}# true announces the traffic log (\`hopwire watch <log-key>\`) and lets teammates reach every service below`,
        `${INDENT}# (\`hopwire connect <peer-key> --port <port> --service <name>\`). The shared log holds headers and bodies as`,
        `${INDENT}# captured, including credentials.`,
        `${INDENT}share: ${String(answers.share)}`
    )
    if (answers.team) {
        lines.push(
            `${INDENT}# Only machines of the members of your organisation (Team plan, \`hopwire login\`). The control plane of`,
            `${INDENT}# your account names the keys of the team; your traffic still passes no server.`,
            `${INDENT}team: true`
        )
    } else {
        lines.push(
            `${INDENT}# Only these public keys may watch and connect (each teammate prints theirs with \`hopwire id\`).`,
            `${INDENT}# Without the list everyone who has the keys gets in.`,
            `${INDENT}# allow:`,
            `${INDENT}#     - 0000000000000000000000000000000000000000000000000000000000000000`,
            `${INDENT}# Instead of the list: only machines of the members of your organisation (Team plan, \`hopwire login\`).`,
            `${INDENT}# The control plane of your account then names the keys of the team; your traffic still passes no server.`,
            `${INDENT}# team: true`
        )
    }
    lines.push(
        `${INDENT}# With team: teammates whose network allows no direct connection (UDP blocked, strict NAT on both sides) come`,
        `${INDENT}# in through the relay of your account's edge on port 443, end-to-end encrypted. Direct P2P is tried first.`,
        `${INDENT}# relay: true`,
        `${INDENT}# With share: the coding agents of teammates who watch the log (\`hopwire watch --agent\`) may read the`,
        `${INDENT}# exchanges captured from now on. What an agent reads goes to its model provider.`,
        answers.allowAgents ? `${INDENT}allowAgents: true` : `${INDENT}# allowAgents: true`,
        `${INDENT}# With share: teammates who watch the log also see the new entries of the services' log files (logs:).`,
        `${INDENT}# Logs often hold secrets and other people's data; their coding agents read them only with allowAgents.`,
        answers.shareLogs ? `${INDENT}shareLogs: true` : `${INDENT}# shareLogs: true`,
        '',
        '# One entry per local service; the name shows in the inspector and is what a teammate passes to --service.',
        '# Every service gets a loopback entry point, counted up from 4041 in the order of this file (the port of the',
        '# inspector is left out).',
        'services:'
    )

    answers.services.forEach((service, index) => {
        if (index > 0) {
            lines.push('')
        }
        lines.push(
            `${INDENT}${yamlKey(service.name)}:`,
            `${INDENT}${INDENT}# An http URL on this machine without a path.`
        )
        lines.push(`${INDENT}${INDENT}local: ${service.local.origin}`)
        lines.push(
            `${INDENT}${INDENT}# Log files whose new entries are shown next to the traffic, linked to the requests they were written`,
            `${INDENT}${INDENT}# during (nothing written before the start is read). Relative to this file; a * in the file name follows`,
            `${INDENT}${INDENT}# the newest match. They stay on this machine unless p2p.shareLogs.`
        )
        if (service.logs.length > 0) {
            lines.push(
                `${INDENT}${INDENT}logs:`,
                ...service.logs.map((log) => `${INDENT}${INDENT}${INDENT}- ${JSON.stringify(log)}`)
            )
        } else {
            lines.push(`${INDENT}${INDENT}# logs:`, `${INDENT}${INDENT}#     - storage/logs/laravel.log`)
        }
        lines.push(
            `${INDENT}${INDENT}# Signing secrets of its webhooks, by the name of the environment variable that holds each (never the`,
            `${INDENT}${INDENT}# secret itself): the terminal marks every webhook's signature as valid or wrong.`,
            `${INDENT}${INDENT}# webhooks:`,
            `${INDENT}${INDENT}#     stripe: STRIPE_WEBHOOK_SECRET`
        )
        if (!service.public) {
            return
        }
        lines.push(`${INDENT}${INDENT}public: true`)
        if (service.subdomain !== null) {
            lines.push(
                `${INDENT}${INDENT}# Reserved by your organisation in the control plane.`,
                `${INDENT}${INDENT}subdomain: ${service.subdomain}`
            )
        } else {
            lines.push(
                `${INDENT}${INDENT}# Without a subdomain the fixed URL of your organisation is served. A subdomain it reserved:`,
                `${INDENT}${INDENT}# subdomain: my-app`
            )
        }
        lines.push(
            `${INDENT}${INDENT}# Uncomment to have the edge ask for user and password (HTTP Basic Auth) before a request reaches`,
            `${INDENT}${INDENT}# this machine. The password is read from the environment variable named here when the tunnel starts,`,
            `${INDENT}${INDENT}# so it never stands in this file.`,
            `${INDENT}${INDENT}# auth:`,
            `${INDENT}${INDENT}#     basic: user:\${${basicAuthVariable(service.name)}}`
        )
    })

    return `${lines.join('\n')}\n`
}

/**
 * A service name as a key of the mapping: plain when it is a plain word YAML reads as a string, otherwise in double
 * quotes (a JSON string is a valid double-quoted YAML scalar). `true`, `null`, `8080` or `my app` are quoted.
 */
function yamlKey(name: string): string {
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(name)
        ? name
        : JSON.stringify(name)
}

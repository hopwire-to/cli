import { DOCS_URL } from './output.js'

/** Registers hopwire mcp with a coding agent: the help of hopwire mcp and the last line of hopwire init name it. */
export const AGENT_SETUP_COMMAND = 'claude mcp add hopwire -- hopwire mcp'

/**
 * The short help: one screen that names every command in four groups, and one screen per command with its options in
 * a line each and a few examples. The long text of every option stays in the full reference (hopwire help --all) and
 * in the docs; a line here says what an option does, not everything about it.
 */

interface OptionHelp {
    /** As it is typed, with its value: --listen <port> */
    flag: string
    what: string
}

interface CommandHelp {
    /** What follows the name: <port>, [<exchange-id>] */
    args: string
    /** A shorter form of args for the overview, whose first column is 21 characters wide */
    overviewArgs?: string
    /** The line of the overview, and the first line of the command's own help */
    summary: string
    /** The options in the order a person needs them: the common ones first */
    options: OptionHelp[]
    examples: Array<[command: string, what: string]>
    /** The page of the docs that explains the command */
    docs: string
}

const FORCE: OptionHelp = { flag: '--force', what: 'Stop the tunnel that holds the data directory and start this one' }
const NO_AGENT: OptionHelp = { flag: '--no-agent', what: 'Do not let a coding agent on this machine read the traffic' }
const AGENT: OptionHelp = { flag: '--agent', what: 'Fail when the socket for coding agents cannot open' }
const WEBHOOK_SECRET_SIGN: OptionHelp = {
    flag: '--webhook-secret <provider>=<VARIABLE>',
    what: 'Sign the webhooks again with the secret in that environment variable',
}

export const COMMANDS: Record<string, CommandHelp> = {
    http: {
        args: '<port>',
        summary: 'Put Hopwire in front of a local service',
        options: [
            { flag: '--public', what: 'Give the service a public HTTPS URL (run hopwire login once before)' },
            { flag: '--subdomain <name>', what: 'With --public: a subdomain your organisation reserved' },
            { flag: '--share', what: 'Let teammates reach the service and follow the traffic over P2P' },
            { flag: '--allow <pubkey>', what: 'With --share: only this public key gets in; repeatable' },
            { flag: '--team', what: 'With --share: only machines of your organisation get in (Team plan)' },
            { flag: '--relay', what: 'With --share: teammates on strict networks come in through the edge' },
            { flag: '--log <path>', what: 'Show new entries of a log file next to the requests; repeatable' },
            {
                flag: '--webhook-secret <provider>=<VARIABLE>',
                what: 'Check webhook signatures with the secret in that environment variable',
            },
            { flag: '--listen <port>', what: 'Port of the entry point (default 4041, 0 picks a free one)' },
            { flag: '--inspect <port>', what: 'Port of the inspector (default 4040, 0 picks a free one)' },
            { flag: '--no-inspect', what: 'Run without the inspector' },
            { flag: '--name <service>', what: 'Service name in the traffic log (default "default")' },
            { flag: '--plain', what: 'Print lines instead of the full-screen view' },
            { flag: '--share-logs', what: 'With --share and --log: teammates see the log entries too' },
            { flag: '--log-request-id', what: 'With --log: send X-Hopwire-Exchange-Id to the service' },
            { flag: '--allow-agents', what: "With --share: teammates' coding agents may read new traffic" },
            { flag: '--no-ws-capture', what: 'Record the handshake of a WebSocket but not its messages' },
            NO_AGENT,
            AGENT,
            FORCE,
        ],
        examples: [
            ['hopwire http 3000', 'Record every request to the service on port 3000'],
            ['hopwire http 3000 --public', 'The same, with a public URL for a webhook provider'],
            ['hopwire http 3000 --share', 'The same, with keys to send to a teammate'],
        ],
        docs: 'getting-started',
    },
    up: {
        args: '',
        summary: 'Start every service of hopwire.yaml',
        options: [
            { flag: '--config <path>', what: 'The config file (default hopwire.yaml in the working directory)' },
            { flag: '--plain', what: 'Print lines instead of the full-screen view' },
            NO_AGENT,
            AGENT,
            FORCE,
        ],
        examples: [
            ['hopwire init', 'Write a hopwire.yaml by answering a few questions'],
            ['hopwire up', 'Start what the file says'],
        ],
        docs: 'hopwire-yaml',
    },
    init: {
        args: '',
        summary: 'Write a hopwire.yaml by answering questions',
        options: [
            { flag: '--config <path>', what: 'The file to write (default hopwire.yaml); never replaces one' },
            { flag: '--yes', what: 'Ask nothing and write what the flags below say' },
            { flag: '--service <name>=<port|url>', what: 'With --yes: a service and its port; repeatable' },
            { flag: '--public <name>', what: 'With --yes: give this service a public URL; repeatable' },
            { flag: '--subdomain <name>=<sub>', what: 'With --yes: the subdomain of a public service' },
            { flag: '--share', what: 'With --yes: share over P2P' },
            { flag: '--team', what: 'With --yes: share with your organisation only' },
            { flag: '--allow-agents', what: "With --yes: teammates' coding agents may read new traffic" },
        ],
        examples: [
            ['hopwire init', 'Answer a few questions'],
            ['hopwire init --yes --service api=3000 --public api', 'The same without questions'],
        ],
        docs: 'hopwire-yaml',
    },
    watch: {
        args: '<log-key>',
        summary: "Follow a teammate's traffic and replay it",
        options: [
            { flag: '--replay-target <url>', what: 'Your own service that replays go to; without it Replay is off' },
            { flag: '--team', what: 'For a teammate who shares with --team' },
            { flag: '--relay', what: 'Go through the edge when no direct connection comes about' },
            { flag: '--log <path>', what: 'Show new entries of a log file of your service; repeatable' },
            { flag: '--inspect <port>', what: 'Port of the inspector (default 4040, 0 picks a free one)' },
            { flag: '--plain', what: 'Print lines instead of the full-screen view' },
            { flag: '--agent', what: 'Let a coding agent here read what your teammate allowed for agents' },
            FORCE,
        ],
        examples: [
            ['hopwire watch <log-key> --replay-target http://127.0.0.1:3000', 'Watch, and replay to your service'],
        ],
        docs: 'private-mode',
    },
    connect: {
        args: '<peer-key>',
        summary: "Reach a teammate's service",
        options: [
            { flag: '--port <port>', what: "Local port that reaches the teammate's service (0 picks a free one)" },
            { flag: '--service <name>', what: 'Which service, when the teammate shares more than one' },
            { flag: '--allow-host <host>', what: 'Also answer requests with this Host header; repeatable' },
            { flag: '--team', what: 'For a teammate who shares with --team' },
            { flag: '--relay', what: 'Go through the edge when no direct connection comes about' },
        ],
        examples: [
            [
                'hopwire connect <public-key>.<secret> --port 4141',
                'With the whole key their --share prints; then send requests to http://127.0.0.1:4141',
            ],
        ],
        docs: 'private-mode',
    },
    skill: {
        args: '[install | remove]',
        overviewArgs: '',
        summary: 'Teach your coding agent when to use Hopwire',
        options: [
            { flag: '--project', what: 'Into ./.claude/skills of this project, not your home directory' },
            { flag: '--agents-md', what: 'Into ./AGENTS.md, for agents that read that file' },
            { flag: '--force', what: 'Replace a skill file there that Hopwire did not write' },
        ],
        examples: [
            ['hopwire skill install', 'Into ~/.claude/skills/hopwire, for Claude Code in every project'],
            ['hopwire skill install --agents-md', 'A marked block in ./AGENTS.md, for Codex and others'],
            ['hopwire skill', 'Print it, to read it or place it by hand'],
        ],
        docs: 'coding-agents',
    },
    send: {
        args: '<provider> [<event>]',
        overviewArgs: '<provider>',
        summary: 'Send a test webhook as the provider would',
        options: [
            { flag: '--target <url>', what: 'Where it goes, with the path: 4041/webhooks/stripe or a URL' },
            { flag: '--webhook-secret <provider>=<VARIABLE>', what: 'Sign it with the secret in that variable' },
            { flag: '--body <file>', what: 'Send this file instead of a sample, for any provider' },
        ],
        examples: [
            [
                'hopwire send stripe invoice.paid --target 4041/webhooks/stripe',
                'A sample through the tunnel, which records it',
            ],
            [
                'hopwire send stripe invoice.paid --target 4041/hooks --webhook-secret stripe=STRIPE_SECRET',
                'Signed as Stripe signs, with your secret',
            ],
            [
                'hopwire send slack --body command.txt --target 4041/slack --webhook-secret slack=SLACK_SECRET',
                'A body of your own, signed as Slack signs',
            ],
        ],
        docs: 'cli-reference',
    },
    fix: {
        args: '[<exchange-id>]',
        summary: 'Replay a failed request until it passes',
        options: [
            { flag: '--watch <dir>', what: 'A folder whose changes start a new attempt; repeatable' },
            WEBHOOK_SECRET_SIGN,
        ],
        examples: [['hopwire fix', 'The newest failed request of the running tunnel, after every file change']],
        docs: 'cli-reference',
    },
    snapshot: {
        args: '<file>',
        summary: 'Write the recorded requests to a file',
        options: [
            { flag: '--since <time>', what: 'Only requests of the last 30s, 30m, 2h or 1d (default 30m)' },
            { flag: '--last <n>', what: 'At most the newest n requests (default 200)' },
            { flag: '--service <name>', what: 'Only requests of this service' },
            { flag: '--path <text>', what: 'Only requests whose path contains this text' },
        ],
        examples: [['hopwire snapshot hooks.snapshot.json', 'The last 30 minutes of the running tunnel']],
        docs: 'cli-reference',
    },
    verify: {
        args: '<file>',
        summary: 'Send a snapshot to your service and compare answers (CI)',
        options: [
            { flag: '--target <url>', what: 'Where the requests go: http://127.0.0.1:3000 or a port' },
            WEBHOOK_SECRET_SIGN,
            { flag: '--strict', what: 'Compare values too, not only the shape of JSON answers' },
            { flag: '--ignore <field>', what: 'Leave a field out, as a dotted path; repeatable' },
        ],
        examples: [['hopwire verify hooks.snapshot.json --target 3000', 'Exits 1 when an answer differs']],
        docs: 'cli-reference',
    },
    chaos: {
        args: '<file>',
        summary: 'Deliver webhooks the way providers really do',
        options: [
            { flag: '--target <url>', what: 'Where the requests go: http://127.0.0.1:3000 or a port' },
            WEBHOOK_SECRET_SIGN,
        ],
        examples: [
            [
                'hopwire chaos hooks.snapshot.json --target 3000',
                'Twice, out of order, with a wrong and an old signature',
            ],
        ],
        docs: 'cli-reference',
    },
    mcp: {
        args: '',
        summary: 'Let your coding agent read and replay the traffic',
        options: [{ flag: '--read-only', what: 'Leave out the replay tool' }],
        examples: [[AGENT_SETUP_COMMAND, 'Register it with your coding agent; the agent starts it']],
        docs: 'coding-agents',
    },
    login: {
        args: '',
        summary: 'Sign in through the browser, for public mode',
        options: [
            { flag: '--profile <name>', what: 'Store the login in this profile (one per organisation)' },
            { flag: '--token', what: 'Paste an API token instead of signing in through the browser' },
            { flag: '--no-browser', what: 'Print the sign-in page without opening it' },
            { flag: '--api <url>', what: 'The control plane (default https://hopwire.to)' },
        ],
        examples: [['hopwire login', 'Opens the sign-in page and waits for your approval']],
        docs: 'public-mode',
    },
    logout: {
        args: '',
        summary: 'Remove the stored API token from this machine',
        options: [],
        examples: [],
        docs: 'public-mode',
    },
    profiles: {
        args: '',
        summary: 'List the logins on this machine',
        options: [],
        examples: [],
        docs: 'cli-reference',
    },
    use: {
        args: '<profile>',
        summary: 'Make another profile the current one',
        options: [],
        examples: [['hopwire use acme', 'After hopwire login --profile acme']],
        docs: 'cli-reference',
    },
    id: {
        args: '',
        summary: 'Print the public key of this machine',
        options: [],
        examples: [],
        docs: 'private-mode',
    },
    rotate: {
        args: '',
        summary: 'New keys for this machine, for when one went to the wrong person',
        options: [],
        examples: [],
        docs: 'private-mode',
    },
    doctor: {
        args: '',
        summary: 'Print a report about this installation',
        options: [{ flag: '--network', what: 'Also test whether this network allows direct P2P connections' }],
        examples: [],
        docs: 'troubleshooting',
    },
}

/** The four groups of the overview; a name in one row shares the line. */
const GROUPS: Array<{ title: string; rows: string[][] }> = [
    { title: 'Start', rows: [['http'], ['up'], ['init']] },
    { title: 'With your team', rows: [['watch'], ['connect']] },
    { title: 'Test and debug', rows: [['send'], ['fix'], ['snapshot'], ['verify'], ['chaos'], ['mcp'], ['skill']] },
]

const ACCOUNT = ['login', 'logout', 'profiles', 'use', 'id', 'rotate', 'doctor']

/** hopwire, hopwire --help and hopwire help: every command on one screen. */
export function overview(): string {
    const lines = [`Usage: hopwire <command>   Guides and docs: ${DOCS_URL}`, '']
    for (const group of GROUPS) {
        lines.push(group.title)
        for (const [name = ''] of group.rows) {
            const command = COMMANDS[name]
            if (command !== undefined) {
                lines.push(
                    `  ${`${name} ${command.overviewArgs ?? command.args}`.trimEnd().padEnd(21)}${command.summary}`
                )
            }
        }
        lines.push('')
    }
    lines.push('Account and machine', `  ${ACCOUNT.join(', ')}`, '')
    lines.push('hopwire <command> --help   Options and examples; hopwire help --all: everything')
    return lines.join('\n')
}

/** hopwire <command> --help: what it does, examples, its options in a line each. Null for an unknown command. */
export function commandHelp(name: string): string | null {
    const command = COMMANDS[name]
    if (command === undefined) {
        return null
    }
    const lines = [
        `Usage: ${`hopwire ${name} ${command.args}`.trimEnd()}${command.options.length > 0 ? ' [options]' : ''}`,
    ]
    lines.push('', command.summary)
    if (command.examples.length > 0) {
        lines.push('', 'Examples')
        for (const [example, what] of command.examples) {
            lines.push(`  ${example}`, `      ${what}`)
        }
    }
    if (command.options.length > 0) {
        const width = Math.min(Math.max(...command.options.map((option) => option.flag.length)), 24) + 2
        lines.push('', 'Options')
        for (const option of command.options) {
            // A flag wider than the column stands on a line of its own
            if (option.flag.length + 2 > width) {
                lines.push(`  ${option.flag}`, `  ${' '.repeat(width)}${option.what}`)
            } else {
                lines.push(`  ${option.flag.padEnd(width)}${option.what}`)
            }
        }
    }
    lines.push(
        '',
        'Every command also takes --data-dir <path> and --profile <name>.',
        'All details: hopwire help --all',
        `Guide: ${DOCS_URL}/${command.docs}`
    )
    return lines.join('\n')
}

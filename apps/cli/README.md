# Hopwire

Record, share and replay the HTTP traffic of your local services.

- **Private mode** (no account): every request that reaches your local service is recorded in a local traffic log
  and shown in the inspector at `http://127.0.0.1:4040`. Share the log with teammates directly, peer to peer and
  end-to-end encrypted, so they can watch it live and replay requests against their own `localhost`.
- **Public mode** (free account): a public HTTPS URL for your local service, for webhooks and demos.

Requires Node.js 20 or newer. With Homebrew: `brew install hopwire-to/tap/hopwire`.

```bash
npm install -g hopwire
hopwire http 3000            # record and inspect the traffic of the service on port 3000
hopwire http 3000 --share    # let teammates watch and replay it, peer to peer
hopwire login                # once, for public URLs
hopwire http 3000 --public   # a public HTTPS URL for the service
hopwire init                 # write a hopwire.yaml for every service of the project
hopwire up                   # start them all
```

Documentation: https://hopwire.to/docs. Terms: https://hopwire.to/terms. Security reports:
https://hopwire.to/security.

## Licence

The CLI, the inspector and the protocol are licensed under the Apache License, Version 2.0: see `LICENSE` and
`NOTICE`. The inspector's files contain third-party software and fonts (Vue, Tailwind CSS, JetBrains Mono, Space
Grotesk); their licences are in `dist/inspector/THIRD-PARTY-NOTICES.txt`. The hosted service (the edge behind public URLs and the account service) is not part of this package and
is used under the terms above.

"Hopwire" and the Hopwire logo are not covered by the licence. A fork or a modified build needs a name of its own.

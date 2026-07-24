# Security Policy

This is the vulnerability _disclosure_ policy — how to report a security issue
in IDTP and what to expect after you do. For the architecture-level security
model (webhook authentication, payload and memory limits, the row-level-security
posture, and signed-URL lifetime), see [docs/security.md](docs/security.md).

## Supported versions

IDTP is a reference implementation, currently at its Phase 1 release. Security
fixes land on the `main` branch; there is no back-porting to older tags. If you
run a fork or a pinned tag (e.g. `phase1_alpha`), rebase onto `main` to pick up
fixes.

| Version        | Supported               |
| -------------- | ----------------------- |
| `main`         | Yes                     |
| `phase1_alpha` | No — rebase onto `main` |

## Reporting a vulnerability

**Please do not open a public issue for a security vulnerability**, and do not
demonstrate one against infrastructure you do not own.

Report privately through **GitHub's private vulnerability reporting**: open the
repository's **Security** tab and choose **Report a vulnerability**. That opens
a private advisory visible only to you and the maintainers.

Include enough to reproduce the issue: the affected component (`ingest-webhook`,
`event-worker`, a migration, or an adapter), the conditions it requires, and the
impact you observed. A proof-of-concept against your own local stack
(`supabase start`) is ideal.

## What to expect

- **Acknowledgement within 3 business days** of your report.
- An initial assessment — severity, and whether we can reproduce it — once it is
  triaged.
- Coordinated disclosure: we agree on a fix timeline and any public advisory,
  and credit you unless you prefer to remain anonymous.

## Scope

In scope: anything that lets an unauthenticated caller bypass webhook
authentication, exhaust worker or database resources, corrupt or exfiltrate
inbox data, or escalate access through the Edge Functions, migrations, or
adapters.

Out of scope: vulnerabilities in Supabase, Deno Deploy, OpenAI, HubSpot, or
Telegram themselves — report those to the respective vendor — and findings that
require credentials or infrastructure access you were legitimately granted.

## A note on leaked credentials

If you find a real credential committed to this repository's history, treat it
as compromised and rotate it immediately; a history rewrite is secondary to
rotation. The repo ships a pre-commit secret guard at
[`.githooks/pre-commit`](.githooks/pre-commit) that rejects credential-shaped
strings before they are committed — see [docs/security.md](docs/security.md) §5
for how to enable it and what it catches. The guard only sees staged diffs, so
it is a backstop, not a guarantee.

# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately using GitHub private vulnerability reporting:

https://github.com/benjiidelpech-ctrl/test-weakening-guard/security/advisories/new

Do not open a public issue for a security problem. Include the affected version, what you observed, and steps to reproduce. You will get an acknowledgement and a follow-up in that advisory thread.

## Scope

test-weakening-guard is a local hook script (`scripts/test-weakening-guard.cjs`). It makes no network calls, starts no process, writes nothing to disk and sends no data. Reports about reading files it should not read, a way to make it run unexpected code, or blocking or approving a call in error are in scope.

## Supported versions

Only the latest release receives fixes.

## Support

Bug reports and questions: https://github.com/benjiidelpech-ctrl/test-weakening-guard/issues

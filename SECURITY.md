# Security and disclosure

## Suspected violations in a system we test

If a run suggests that a queue or engine breaks a promise in its documentation, treat it as confidential:

1. Do not open a public issue or pull request, here or in the system's repository.
2. Rule out the harness and the setup. Reduce the run with `pnpm faultline shrink` and measure how often it comes back with `pnpm faultline repro`.
3. Report it privately to the maintainers of Faultline through GitHub's "Report a vulnerability" button in the Security tab. Attach the reproducer.

We then contact the system's maintainers with the reproducer and the draft report. By default they have 90 days before anything is published. If they need longer for a fix, we talk about it. Their response is published with the report if they wish. Until then the public results show "under disclosure" for that property and nothing else.

`faultline report` helps with this. It keeps such findings out of the draft and writes them to `private/disclosures/`, which git ignores.

## Vulnerabilities in Faultline

Use the same button. Of special interest is anything that lets a fault or a container reach beyond its own run: the host's network, clock or processes, other containers, or a Docker daemon on another machine.

## What Faultline does on your machine

- It starts containers through your local Docker daemon and removes them afterwards. It refuses a remote daemon unless `FAULTLINE_ALLOW_REMOTE_DOCKER=1` is set.
- Workers get the `NET_ADMIN` capability inside their own network namespace, for partitions. No container is privileged or shares a namespace with the host.
- Ports are published on `127.0.0.1` only.
- In CI mode it runs the images you name, with the same restrictions.

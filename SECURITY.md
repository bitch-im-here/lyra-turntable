# Security Policy

## Supported versions

Only the [latest release](https://github.com/bitch-im-here/lyra-turntable/releases/latest)
of Lyra Turntable receives security fixes. Please update before reporting.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Include the Lyra version, your Windows version, the steps to reproduce, and the impact you expect.

Remove passwords and personal paths from any logs you attach.

If the **Report a vulnerability** button is not available, open a public issue titled
**Security contact request**. Put **no details** about the problem in it. The maintainer
will then set up a private channel with you.

## What to expect

- A first reply within **14 days**.
- If the report is confirmed, a fix in a new release. Medium or higher severity
  issues are fixed within **60 days** of becoming publicly known.
- Fixed vulnerabilities are listed in the release notes and in `CHANGELOG.md`,
  with credit to you unless you prefer to stay anonymous.

## Scope

In scope: the Lyra app, its audio file and tag parsing, its installer, its release
workflow, and how it downloads, starts and talks to the optional slskd engine.

Vulnerabilities inside foobar2000 or slskd themselves should be reported to those projects.

# Governance

Lyra Turntable is a small open-source Windows music player. This page says who does what,
how decisions are made, and what happens if one person is away. It also lists the gaps we know about.

See also: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md),
[docs/ROADMAP.md](docs/ROADMAP.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Roles

| Role | Person | GitHub access |
|---|---|---|
| Lead (founder) | Hoai Pham, [bitch-im-here](https://github.com/bitch-im-here) | Owner / admin |
| Maintainer | Thuc Cai Huu, [caihuuthuc](https://github.com/caihuuthuc) | Write |

Hoai and Thuc are friends. They do not work for the same company.

**The lead**
- decides what goes into the project and what does not;
- owns the repository settings and the list of collaborators;
- owns security reports (see [SECURITY.md](SECURITY.md)).

**The maintainer**
- handles issues;
- reviews code in pull requests;
- merges pull requests. A merge into `main` can publish a release (see [Releases](#releases)).

Everyone else can contribute through issues and pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md).

**Account security.** Everyone with write access to this repository, or an account on SignPath, must use
multi-factor authentication on GitHub and on SignPath.

### Code signing roles

These are the roles that [SignPath Foundation](https://signpath.org/terms) asks signed projects to name.

| SignPath role | Who | What they do |
|---|---|---|
| Authors (trusted committers) | Hoai Pham, Thuc Cai Huu | May commit to the repository |
| Reviewers | Hoai Pham, Thuc Cai Huu | Review every pull request from anyone else before it is merged |
| Approvers | Hoai Pham | Approve each signing request by hand before a release is signed |

## How decisions are made

Decisions are discussed in public, in issues and pull requests. After the discussion, the lead decides.
There is no vote and no other body. The lead's decision is final.

The roadmap in [docs/ROADMAP.md](docs/ROADMAP.md) shows what the project intends to do. It is a list
of intentions, not promises.

## Becoming a maintainer

There is no fixed threshold, such as a number of pull requests or a length of time.
Contributions happen through pull requests ([CONTRIBUTING.md](CONTRIBUTING.md)).
The lead decides whether to invite someone. If the lead invites them, the lead gives them write access
on GitHub and adds them to the roles table above.

## Releases

A merge into `main` that changes the app publishes a new GitHub Release automatically.
The workflow is [`.github/workflows/release.yml`](.github/workflows/release.yml).
It tests and builds the installer, then publishes it.

Merges that only change docs or tests do not publish a release.
The list of paths that count as the app is `app_paths` in
[`.github/scripts/plan-release.sh`](.github/scripts/plan-release.sh).

The workflow uses the built-in `GITHUB_TOKEN` (plus a short-lived OIDC token in the release job
for a keyless Sigstore build-provenance attestation and `.sigstore.json` bundle from version 1.1.9 on).
No personal signing key and no repository secret is needed.
The installer is not Windows Authenticode code-signed.

## Continuity

What keeps working if one person is away:

- Two people can review and merge pull requests into `main`: the lead and the maintainer, who has write access (checked 2026-12-20).
- Releases need no personal secret, so the maintainer can publish them by merging.
- Thuc has agreed to handle issues, review code and publish releases within one week if Hoai is away.

### Known gaps

These are gaps, not promises. We do not say if or when they will be fixed.

- Only the repository owner can change repository settings, add or remove collaborators, manage
  security settings, transfer, archive or delete the repository, and manage deploy keys and webhooks.
- Only the owner can see private vulnerability reports and create security advisories.
  The maintainer can see an advisory only if the owner adds them to it.
- The repository is under a personal account, not an organization.
- It is not known from the repository whether a GitHub successor is set for the account.
- The code-of-conduct email reaches only the lead ([CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)).
- Most commits so far come from the lead (358 of 377 on `main`, checked 2026-12-20). The maintainer
  can do the tasks listed above, but has written far less of the code.

<p align="center">
  <img src="docs/assets/kawal-mark.svg" width="96" alt="Kawal logo">
</p>

<h1 align="center">Kawal</h1>

<p align="center">
  <b>Facts first. Then a second opinion.</b><br>
  Extra eyes on every pull request: a security check you run yourself.
</p>

<p align="center">
  <img alt="status: early alpha" src="https://img.shields.io/badge/status-early%20alpha-FFB21A?style=flat-square">
  <img alt="free" src="https://img.shields.io/badge/price-free-0E1420?style=flat-square">
  <img alt="license: Apache-2.0 with Commons Clause" src="https://img.shields.io/badge/license-Apache--2.0%20%2B%20Commons%20Clause-1A2333?style=flat-square">
  <img alt="self-hosted" src="https://img.shields.io/badge/runs%20on-your%20own%20infra-3FB950?style=flat-square">
</p>

---

Kawal reads each pull request and tells you, in plain words, what could be a security problem. It does this before a human reviewer looks.

It works in two steps:

1. **Facts.** Deterministic scanners check the change in a fresh, throwaway machine: code rules, data-flow (taint), secrets, and known-vulnerable dependencies. Each finding comes from a rule you can read. These findings set the pass/fail check.
2. **A second opinion.** An AI reviewer then reads the risky parts of the diff, _with the facts in hand_, and adds what rules can't see, such as a missing ownership check. Its notes never block the merge.

You get one summary comment, inline notes, and one-click fixes where a safe fix exists.

> **Alpha.** Kawal is free, a side project rather than a paid service. Expect rough edges, and please tell us what breaks. Contributors are welcome: open an issue or a pull request. Updates and the sign-up list are at [kawal.live](https://www.kawal.live).

---

## What it looks like

Everything below is from a real pull request on our demo repo: a small Flask API with a few mistakes planted in one change.

### One summary, with the check already decided

<img src="docs/assets/summary-comment.png" alt="Kawal summary comment on a pull request" width="820">

The static findings (SQL injection, shell command injection, unsafe YAML load, TLS verification turned off, a committed API key) block the merge. The AI notes sit next to them, marked so you know which is which.

### Fixes you can apply in one click

<img src="docs/assets/one-click-fix.png" alt="One-click suggested fix for unsafe YAML loading" width="820">

When the fix is small and safe, Kawal posts it as a GitHub suggestion. When the rule and the AI agree, the note says so ("static + AI").

### Bugs that rules can't see

<img src="docs/assets/ai-catches-logic-bug.png" alt="AI review flags a missing ownership check" width="820">

No rule fired on this line: the code is valid, it just forgets to check that the invoice belongs to the caller. The AI reviewer caught it and explained why it matters.

> The screenshots come from our own self-hosted install, so the bot shows our app's name. Yours will show the name you give your own GitHub App.

---

## How it works

```mermaid
flowchart TD
    PR([Pull request opened or updated]) -->|webhook, signature checked| CTRL[Control server<br/>queue + state]
    CMD([/kawal commands<br/>rescan · dismiss · review]) --> CTRL

    CTRL -->|one fresh VM per scan| VM

    subgraph VM [Throwaway scan machine: no secrets, destroyed after]
        direction TB
        FETCH[Fetch only this PR's code] --> SCOPE[Work out what changed]
        SCOPE --> RULES[Code rules<br/>Opengrep]
        SCOPE --> TAINT[Data-flow<br/>user input → dangerous call]
        SCOPE --> SECRETS[Secrets<br/>gitleaks]
        SCOPE --> DEPS[Dependency CVEs<br/>OSV advisories]
        RULES & TAINT & DEPS --> REACH[Reachability<br/>is the risky code actually called?]
    end

    REACH --> TIERS
    SECRETS --> TIERS
    TIERS{Tier each finding<br/>block · warn · note} --> CHECK[[GitHub check posted<br/>pass or fail: facts only]]

    CHECK --> AI

    subgraph AI [AI lane: second opinion, never blocks]
        direction TB
        REDACT[Redact secrets<br/>skip secret-like files] --> CHUNK[Split diff by risk<br/>riskiest parts first]
        CHUNK --> MODEL[Model reads diff + Kawal's facts<br/>no tools, no network, no repo access]
        MODEL --> VERIFY[Mechanical checks<br/>line exists? file in PR? already dismissed?]
    end

    VERIFY --> OUT
    CHECK --> OUT
    OUT[One summary comment<br/>inline notes · one-click fixes<br/>AI items marked as AI]
```

### Why it's built this way

| Choice                                              | Why it matters to you                                                                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A fresh machine for every scan**                  | Pull request code is untrusted. It runs where it can't reach your secrets or other scans, and the machine is thrown away afterwards.                           |
| **Facts decide pass/fail; AI never does**           | The merge gate is repeatable: same code, same result. A model's bad day can't block your team, or wave a bug through.                                          |
| **The AI reads Kawal's facts, not just the diff**   | It starts from what the scanners already proved, so it spends its effort on logic problems instead of repeating them.                                          |
| **The model gets no tools**                         | It can't browse your repo, run commands or call the network. A malicious PR that tries to talk to the AI ("ignore your instructions...") has nothing to steer. |
| **Secrets are removed before the AI sees anything** | Secret-like files are never sent or even named to the model.                                                                                                   |
| **Every AI note is checked mechanically**           | Notes pointing at lines or files that aren't in the PR are dropped, and notes you dismissed stay dismissed, even if the wording changes.                       |
| **You host it**                                     | Your code goes to your own server and your chosen model provider. Nothing goes to us.                                                                          |

More detail: [docs/SECURITY.md](docs/SECURITY.md).

---

## Numbers (our own test sets)

We measure Kawal on small apps with planted, known mistakes. We tune on one set (the dev set) and keep separate held-out apps that we never tune on.

| What                                                                | Result                 |
| ------------------------------------------------------------------- | ---------------------- |
| AI recall on held-out apps (share of planted issues found, per run) | **73%**                |
| …found in at least one run                                          | **83%**                |
| AI items shown that were real problems                              | **89%** (136 of 153)   |
| AI cost per pull request                                            | about **$0.004–0.006** |

These are our numbers on our test apps, not a guarantee for your code. The static scanners catch the classic patterns on their own. The AI lane is there to add what they miss.

---

## Run it yourself

You'll need: a server that can run Docker, a GitHub App you create (you choose its name), and optionally a model API key for the AI lane. The AI lane is off until you set `KAWAL_AI_REVIEW=on`; without it, Kawal still runs every static check.

1. **Install:** Node.js and pnpm, then `pnpm install` and `pnpm check` to make sure everything passes.
2. **Create your GitHub App** with the permissions listed in the guide (including Issues: read, so `/kawal` commands work).
3. **Deploy** the control server and set its variables.
4. **Install the App** on a test repo and open a pull request.

The full step-by-step guide: [deploy/railway.md](deploy/railway.md). It uses Railway, but the steps translate to any host that runs containers.

You can also scan a folder locally, without GitHub:

```sh
kawal scan --base main .     # scan what changed since main, print JSON
```

### Commands on a pull request

| Comment                             | What it does                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `/kawal rescan`                     | Scan the PR again                                                                             |
| `/kawal review`                     | Run the AI review on demand                                                                   |
| `/kawal dismiss <id> [reason]`      | Mark an AI note as not a problem (it stays hidden afterwards); `/kawal undismiss` reverses it |
| `/kawal ignore` / `/kawal unignore` | Mark a static finding as a false positive so it never blocks                                  |

---

## License

Kawal is **source available** under the **Apache License 2.0 with the Commons Clause**. You may use it, change it and share it for free, including at work. You may not sell it, or sell a product or service (hosting and paid support included) whose value comes mainly from Kawal. It is not open source by the OSI definition. See [LICENSE.md](LICENSE.md), [NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Contributions you send by pull request are accepted under the same license.

## Security and feedback

Found a vulnerability in Kawal itself? Please email the contact in [NOTICE](NOTICE) privately rather than opening an issue. How Kawal defends itself is in [docs/SECURITY.md](docs/SECURITY.md). For everything else, open an issue in this repo.

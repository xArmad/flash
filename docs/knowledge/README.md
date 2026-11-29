# Project knowledge (read before changing anything)

This folder is Flash's single source of truth for **why** things are the way they are:
the owner's goals in his own words, every decision with its reason, the contracts that
parallel work must fit, and what was tried and rejected. It is committed, so every chat
and every subagent inherits it. `AGENTS.md` says **how** to work in this repo; this
folder says **what** to build and **why**. When the two disagree, stop and fix one of them.

| File | Holds |
|---|---|
| `VISION.md` | The goal beyond the goal, quoted from the owner with message numbers. |
| `DECISIONS.md` | Numbered decisions (Dnn): the choice, the reason, the evidence, what it replaces. |
| `contracts/` | Interfaces and data shapes fixed **before** implementation (one file per contract; index in `contracts/README.md`). |
| `REJECTED.md` | Ideas tried or proposed and rejected, with why. Do not retry without new evidence. |
| `GLOSSARY.md` | The words this project uses, so 100 agents mean the same thing by them. |

## How this folder is used by the swarm

The owner runs work as cycles of subagent swarms: IDEATE, PLAN, IMPLEMENT, VERIFY, then
feedback and again (owner message 23, `workspace/requests.md`). Two memory layers keep
them one team:

1. **Project knowledge** (this folder, committed): only decisions and findings that held up
   when the coordinator checked them. No raw dumps, no transcripts, no keys.
2. **Scratch board** (`C:\Users\armad\swarm-board\reversecursor\`, outside the repo, never
   committed): every subagent's raw output, drafts, and who owns which file right now.

Why the scratch board is outside the repo (owner asked, message 22): the rule
`.cursor/rules/no-project-cwd-dumps.mdc` records a real incident where a new chat said "hi"
and recited another chat's private dig notes because they had been left inside the
project. Anything in the project folder is read by every new chat's orientation sweep and
indexer. Decisions belong in the codebase; chatter does not.

## Rules

- A subagent that disagrees with a decision here says so in its report. It does not
  quietly build something else. The coordinator decides and updates this folder.
- Contracts change only through the coordinator, before the implementation that uses them.
- Numbers quoted here were measured; each cites where. Do not copy a number from a peer's
  report into code or docs without re-measuring it.
- Never write a key, token or cookie here. Mask to the last two characters.

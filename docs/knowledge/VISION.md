# Vision

## The goal beyond the goal

The owner should never again have to ask "what is going on?". Every chat and every
subagent either makes visible progress on a named model and account, or ends with one
honest, actionable reason; and the work survives infrastructure faults (an exhausted
account, a network blip, a wedged engine, a reboot) instead of dying of them. On top of
that floor, Flash gives the model the best possible context for the best possible output.

## In the owner's words (verbatim, `workspace/requests.md`)

- Message 1: "The priority order should be this: OpenCode Go Key -> Direct DeepSeek API key. So if there's another OpenCode Go Key, it has higher priority over the direct deepseek api"
- Message 3: "the extra usage/pay as you go isn't subsizided like the opencode subscriptions"
- Message 6: "mind you i paused the generation and i reverted, you shouldn't have been able to see that, that's another issue/error/bug"
- Message 7: the engine must be "commiteable to the public"
- Message 8: "if you already know the limits are exhausted and you know when it'll be back, why would you keep retrying Go 1? Same logic with Go 2 or Go 3 or the next 100 Go's in there or Claude accounts in there?"
- Message 9: "It's stuck in Planning next moves ... if they ever escape the planning next moves hell, the parent would think it's completed and if it never escapes it looks active, at this point idk what's going on and i'm very confused on what's being communicated or being shown"
- Message 10: "STOP SPAWNING TERMINALS IN MY FUCKING WINDOW, USE CURSORS TERMINALS"
- Message 14: "Your subagents spawned with effort on Off"
- Message 15: "I just changed my wifi from 5g to the 6g version and the subagents and main chats completely flopped. OBVIOUSLY, they should continue when the signal is back"
- Message 18: "I'm out of deepseek v4.1 flash 1017 usage, use hy4 flash free on high effort for subagents"
- Message 22: "why a folder outside the project? ... wouldn't we want it inside of the project so that it can go into our codebase context/knowledge?"
- Message 23: "find the BEST solution, the BEST system, the BEST engine for the BEST output quality. I don't want a patch-up. I want real refactors, real innovation, BIG changes. Previous work just kept reskimming the top and never actually changed anything."

## What "best" means here, measurably

| Property | Target | Outside judge |
|---|---|---|
| A turn never dies of a known-exhausted account | 0 turns end with "no configured route" or a raw 402 while any configured rescue row has room | engine log census; driven fake-provider proof |
| A known-exhausted account gets zero calls until its reset | 0 calls to a row inside its cooldown | engine log census per row |
| Every turn shows progress or a reason | first visible event or named phase within 5 s | Cursor requestTraces + engine status events |
| The owner can tell which account served a turn | every turn labelled with a display name, never a hash | status event; string inventory proof |
| The owner's instructions survive long chats | 0 owner messages dropped by context shaping | driven body-capture proof |
| Safe to publish | 0 real-shape keys in tracked files or history; gate catches `oc_sk_...` | publishability gate on a fake key |
| Bounded state | hot engine DB under 1 GiB | file size |

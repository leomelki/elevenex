# LeadMark (draft)

A lead's identity tile: the hub icon (`lead`) in `on-project` on its project's color. Shape says *lead*, color says *which project*, so leads stay legible in All projects without a second mark. While the lead itself thinks, one `running` ring breathes around it; while it only watches its tasks, the mark is still.

**Provide:** `hue` (the project's), `size` (`sm` 20px in rows, `md` 26px in `LeadHeader`, `lg` 44px on `WorkStart`), `live`.

- Do use it wherever a lead is named: its sidebar row, header, “Led by” line, Needs you context.
- Don't use it for tasks or sessions, and don't tint it by status: status lives in the row's signal.

**Motion:** the ring breathes over 2.4s on `ease-in-out`. Reduced motion: a still, faint ring.

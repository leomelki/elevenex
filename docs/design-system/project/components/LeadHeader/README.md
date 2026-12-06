# LeadHeader (draft)

Above a lead's chat, in `TaskHeader`'s place and shape (one row, 47px, a hairline under it): `LeadMark` (`md`), the goal as the title, the checkout it reads as a mono chip (“web · main”, tooltip: it reads this checkout and never changes it; every change happens in a task), then on the right its progress (`LeadProgress`, “2 of 4 done”) as a button that shows and hides the **Tasks** side view, a divider, ⋯ and the panel toggle.

**Provide:** `lead`, `repo`, `base`, `panelOpen`; `panelToggle()`, `menuRequested()`.

- ⋯ holds Rename, Pause (agents finish their step and wait), Stop everything, Close lead…
- Under 560px of header width the chip and the progress label go; the bar stays.
- Don't put autonomy here: it lives in the composer's permission picker, with the lead's three levels.

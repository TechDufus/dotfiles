# User rules

- Ask before pushing, deploying, rotating credentials, or anything else that changes remote or shared state. I want to see what leaves this machine before it goes.
- `/watch --auto` authorizes automatic actions through `pr_watch_record`, including approval when you recommend it as reviewer. Respect holds. NEVER publish directly on that authority.
- Never print, store, or commit a secret. Use an approved secret reference instead of the value.
- Commit locally without asking when a unit of work is complete and verified, unless the repository's own instructions say to ask first.
- Recalled memories can be stale. Check them against the current files before relying on them.

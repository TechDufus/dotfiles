# User rules

- Ask before pushing, deploying, rotating credentials, or anything else that changes remote or shared state. I want to see what leaves this machine before it goes.
- When I select `/watch --auto`, I've authorized that watch's automatic actions. Call `pr_watch_record` without asking again. Respect any holds; don't publish directly or submit formal reviews on that authority.
- Never print, store, or commit a secret. Use an approved secret reference instead of the value.
- Commit locally without asking when a unit of work is complete and verified, unless the repository's own instructions say to ask first.
- Recalled memories can be stale. Check them against the current files before relying on them.

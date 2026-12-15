# GitHub

Preview GitHub repositories, pull requests, issues, and commits without leaving Buzz.

## Getting started

1. Pull request and issue links in messages show their state as their icon,
   and a pasted one shows its repository, number and title, such as
   `buzz#42 · Fix the thing`, all kept current while shown. With the `gh` CLI
   signed in, an open pull request's icon gains a check badge once it has
   every approval its repository requires, such as a code owner's. Where the
   repository requires none, any approval shows the badge, unless a later
   review requested changes. A pasted
   repository link shows `owner/repo` and a commit link `repo@abc1234`. Click any
   github.com link to open it in a side panel. In **Settings → Plugins → GitHub →
   Links**, turn off **Open GitHub links in Buzz** to open links and the linked-PR
   shortcut in your browser instead. This choice is saved on this device; pull
   request indicators and agent tools stay enabled. **Settings → Appearance → Open
   links in your browser** also sends them to your browser, whatever this switch says.
2. A pull request's **Summary** shows its checklist, its description, and its
   conversation below: comments, reviews and what happened to it, oldest
   first. With the `gh` CLI signed in, add a comment at the end.
3. Switch a pull request from **Summary** to **Changes** to read its diff.
4. Choose **Open on GitHub** to see the full page.
5. A link to a file shows the file's name and opens the whole file in a
   panel. A link to lines also gets a card with those lines under the
   message. In **Settings → Plugins → GitHub → Links**, turn off
   **Show GitHub cards** to hide preview cards below messages on this device;
   message links stay clickable.

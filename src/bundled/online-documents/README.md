# Online documents

Opens links to Google Docs, Sheets, Slides and Drive files, Microsoft 365 documents (SharePoint and OneDrive), and Markdown files on GitHub in Buzz's browser view beside the conversation.

## How it works

- **Read-only first.** Google Docs, Sheets and Slides links and SharePoint `Doc.aspx` / `WopiFrame.aspx` links open the service's read-only view first. Choose **Edit** to switch to the link as shared, or **View** to switch back. Opening another document starts read-only again.
- **GitHub Markdown files** open on GitHub's rendered blob page, where GitHub's own edit button lets you edit if you have access. Raw links (`raw.githubusercontent.com` or `/raw/` on `github.com`) open the rendered page without forwarding raw query tokens.
- **Open in browser** opens the original shared link in your default browser. A modified click (⌘-click / Ctrl-click) on the link in chat also opens your browser. Turn on **Settings → Appearance → Open links in your browser** to open all matched links in your default browser instead.
- **Replaceable default.** This panel claims matched links at order 50, so a dedicated plugin for one service (default order 0) automatically takes precedence.

## Limits

- **Follows Buzz's browser view.** The panel registers only on platforms where Buzz provides its embedded browser view (today, the macOS desktop app). Elsewhere, links open in your default browser as usual.
- **Saved sign-ins.** Sign in once per service in the panel; where the platform supports persistent website storage, Buzz keeps your session under separate stores (`buzz.online-documents.google`, `buzz.online-documents.microsoft`, and `buzz.online-documents.github`) until you sign out in the page.
- **Browser view limits.** Downloads, file uploads, and links that open a new window are not supported in the embedded view; use **Open in browser** for those. Links over 2,048 bytes, folders, and direct download/export links stay with your default browser.

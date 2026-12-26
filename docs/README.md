# Documentation

Mahoraga is built on [pi-gui](https://github.com/minghinmatthewlam/pi-gui), so some docs here are ours and some came with it. pi-gui's docs stay in their original places, so that bringing in its later changes does not cause conflicts. Where they say "pi-gui", read "the desktop app underneath".

## Mahoraga

- [Using Mahoraga](using-mahoraga.md): for anyone using the app
- [How Mahoraga works](how-mahoraga-works.md): what we added and where it lives
- [One layer over chat, the terminal and the screen](chat-shell-and-screen.md): how the three become one kind of step
- [Contributing](../CONTRIBUTING.md): how to make a change
- [Repo guidelines](../AGENTS.md): the full rules, for people and agents

## From pi-gui

Still useful:

- [Architecture and ownership](architecture.md): how the desktop app is put together
- [Desktop app](../apps/desktop/README.md): test lanes and packaging
- [CI baseline](ci-baseline.md) and [required CI results](merge-enforcement.md). Our pull requests run one check job, `.github/workflows/check.yml`
- [Desktop extensions](../examples/desktop-extensions/README.md) and [their design](chord-desktop-extension-design.md)

Kept for history:

- [Workspace redesign plan](workspace-redesign-plan.md) and [its verification](workspace-redesign-verification.md)
- the early plans in [`plans/`](../plans)

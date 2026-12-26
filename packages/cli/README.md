<p align="center">
  <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ai-rpg-engine/readme.png" width="400" alt="AI RPG Engine">
</p>

<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://mcp-tool-shop-org.github.io/ai-rpg-engine/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
</p>

# @ai-rpg-engine/cli

Developer CLI for AI RPG Engine — run, author, scaffold, and inspect simulation sessions from your terminal.

## Install

```bash
npm install -g @ai-rpg-engine/cli
```

## Commands

```
ai-rpg-engine run [path]                 Start an interactive session (bundled starter or built module path)
ai-rpg-engine packs [--json]             List installed starter ids, names, and taglines
ai-rpg-engine sidecar <pack-id|path>     Run the simulation as a JSON-RPC server (stdio or --listen TCP)
ai-rpg-engine validate <file.json>       Validate a content pack file (errors + advisories + load gate)
ai-rpg-engine scaffold <kind> <name>     Write a minimal valid content stub
                                         (ability|zone|quest|status|dialogue|entity|item|hazard)
ai-rpg-engine profile <sub> ...          Validate a profile/profile-set JSON, or scaffold a starter profile
ai-rpg-engine create-starter <name>      Scaffold a new starter game from the template
ai-rpg-engine replay [save.json]         Restore a save or checkpoint and resume play
ai-rpg-engine inspect-save [save.json]   Validate and summarize a save file
ai-rpg-engine audit-content <file.json>  Print a dev combat-content audit report
ai-rpg-engine version                    Print the version
ai-rpg-engine help                       Show help
```

### Common Flags

- `run`: `--seed <n>` / `--seed=<n>`, `--pack <id>`, `--list-packs`, `--default-hero`, `--random-hero`, `--ascii`, `--plain`
- `replay`: `[save.json]`, `--checkpoint <n|file>`, `--list-checkpoints`, `--pack <path|id>` (`--replay` is accepted with a `[REPLAY_RESIM_UNSUPPORTED]` notice and restores the save directly; event-log re-simulation is retired)
- `inspect-save`: `[save.json]`, `--json`
- `validate`, `audit-content`, `packs`, `profile validate`: `--json`
- `sidecar`: `--seed <n>`, `--listen <port>`, `--host <addr>`, `--allow-remote`, `--content <pack.json>`, `--manifest <manifest.json>`, `--start <zone-id>`, `--unresolved-ai-profile fail|warn`
- Global: `--ascii`, `--plain` (7-bit glyphs; color stays on `NO_COLOR`), `--version` / `-v`, `--help` / `-h`

Default saves live at `./.ai-rpg-engine/save.json` alongside rotating
`checkpoint-<NNN>.json` snapshots; both `replay` and `inspect-save` also accept
an explicit save file path.

## Quick Start

```bash
# List installed starters and run one with a deterministic seed
ai-rpg-engine packs
ai-rpg-engine run --pack chapel-threshold --seed 482913 --default-hero

# Validate a content pack file
ai-rpg-engine validate ./my-world/content.json

# Run a pack as a headless JSON-RPC sidecar
ai-rpg-engine sidecar chapel-threshold --listen 0

# Scaffold your own starter, then inspect or resume a save
ai-rpg-engine create-starter my-world
ai-rpg-engine inspect-save
ai-rpg-engine replay --list-checkpoints
```

## Documentation

- [CLI Reference (Appendix D)](https://mcp-tool-shop-org.github.io/ai-rpg-engine/handbook/appendix-d-cli-reference/)
- [Quick Start (Ch. 3)](https://mcp-tool-shop-org.github.io/ai-rpg-engine/handbook/03-quick-start/)
- [Handbook](https://mcp-tool-shop-org.github.io/ai-rpg-engine/handbook/)
- [GitHub](https://github.com/mcp-tool-shop-org/ai-rpg-engine)

---

Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>

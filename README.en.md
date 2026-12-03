<p align="center">
  <img src="native/crates/guanlan-desktop/icons/128x128@2x.png" width="96" height="96" alt="Guanlan" />
</p>

# Guanlan (观澜)

[简体中文](README.md) | **English**

> Chronos keeps time. Guanlan reveals the trace. Your folders stay local — every change and decision stays traceable.

Guanlan is a local-first file workbench with zero lock-in. Open an existing folder of code, research notes or exhibition plans and follow the project through its daily records.

Guanlan helps you spend your attention on decisions that need your judgment. When you return to a project, see which decisions are holding up other work. If two plans disagree, open the version recorded that day, compare revisions to find when they diverged, and give the person making the correction the evidence they need. [Time and attention in product design](docs/product-principles.md)

## Install on Windows

Download the Windows x64 package for your release. [GitHub Releases](https://github.com/locooooooooo/guanlan/releases)

Right-click a Markdown file, text file, PDF, or supported image and choose “使用观澜打开” to read it in a separate window. To open that file type with Guanlan on double-click, select Guanlan under **Open with → Choose another app** and choose **Always**. On Windows 11 the file command is also available under **Show more options**. The NSIS installer also adds the folder command to File Explorer.

| File | Purpose |
| --- | --- |
| `Guanlan_<version>_x64-setup.exe` | NSIS installer with File Explorer integration |
| `Guanlan_<version>_x64_zh-CN.msi` | Windows Installer deployment |
| `guanlan-cli-<version>-x86_64-pc-windows-msvc.exe` | Standalone CLI and MCP proxy. Rename to `guanlan.exe` and add it to `PATH` for terminal use |
| `SHA256SUMS` | SHA-256 checksums for the three downloads |

The desktop app requires WebView2. The installers are unsigned, so Windows may display an unknown publisher warning. Users can check for updates manually once an update endpoint is configured. [Update configuration, in Chinese](docs/subsystems/release-pipeline.md#自动更新)

## Using a workspace

When you reopen an indexed video or media folder, the home page shows the saved project summary while the file list loads in batches. The desktop app also checks files within the scan scope and adds offline edits to their version history.

- **Review pending decisions.** The home page brings together decisions waiting for review, recent work sessions and project memory. Open an item to check its source before recording a decision.
- **Trace a change.** Browse the daily timeline for iterations, decisions and memory updates. Use the calendar to find a date or the graph to inspect related files.
- **Read an indexed version.** Open Markdown, Office documents, PDFs, images, HTML or source files from the library. The version history supports resuming a revision and format-aware comparisons. The reader identifies unavailable snapshots.
- **Hand work to an agent.** Collect revisions, excerpts and review notes in the evidence basket and copy a handoff. The home page links back to target files when their versions change. MCP clients can also query the index, submit drafts and record decisions over stdio. [MCP setup, in Chinese](docs/reference.md#mcp-接入)

## Run from source

Use Node.js 22.13 or later. CI uses Node 22. Run Cargo from `native/` so rustup selects the pinned toolchain. [Toolchain configuration](native/rust-toolchain.toml)

Open a terminal at the repository root. Replace the placeholder with an **existing folder**.

```sh
npm ci
cd native
cargo run --locked -p guanlan-service -- serve --root "<your workspace directory>" --port 8787 --watch
```

`--watch` schedules the first scan and watches for later changes. When the service prints `GUANLAN_ENDPOINT=http://127.0.0.1:8787`, leave it running. Open a **second terminal at the repository root**.

```sh
npm run dev
```

Open the URL Vite prints next to `Local` in the second terminal. Vite proxies `/api` to the Rust service. Set `GUANLAN_SERVE` if the backend uses another port. The desktop installer includes the service.

## Data and privacy

Indexes and deduplicated snapshots default to `%LOCALAPPDATA%\Guanlan\workspaces\<rootKey>`. Personal reading progress and bookmarks use the local storage of the current browser or desktop WebView. File operations, decision writeback and draft adoption each have specific safeguards. Confirmed deletions go to the system recycle bin. [Data directories](docs/reference.md#数据目录) · [Workspace writes](docs/subsystems/workspace-writes.md)

Indexing and search run locally. Guanlan has no telemetry or cloud sync. On page load the frontend requests fonts from Google Fonts and uses fallback fonts offline. Users can enable external HTTPS resources in sandboxed HTML previews and manually check for updates when an endpoint is configured.

## Development and documentation

The frontend uses React 19, Vite and Tailwind CSS. Three Rust crates under `native/` provide the domain model and SQLite index, the HTTP/SSE service and MCP proxy, and the Tauri v2 desktop shell. The Node pipeline under `server/` provides the write-parity reference and generates fixtures. [Subsystem guide](docs/subsystems/README.md)

The documentation is in Chinese. The guide links everyday workflows to the CLI manual, subsystem references, data contracts and release instructions. [Documentation guide](docs/README.md)

Read the repository instructions before changing code. Run `npm run gate` before committing. The acceptance criteria explain when to add smoke tests and Node ↔ Rust write parity with `npm run gate -- --full`. [Repository instructions](AGENTS.md) · [Acceptance criteria](docs/code-standards.md#验收标准) · [Contributor guide](docs/contributors.md)

## License

Guanlan is available under the MIT license. The repository also includes a license index for components distributed with the Windows desktop app. [LICENSE](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES)

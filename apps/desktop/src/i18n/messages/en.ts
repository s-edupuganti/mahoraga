/*
 * English copy is the source of truth and the fallback: `MessageKey` is derived
 * from this object, so `t()` accepts only these keys, and any key another catalog
 * leaves out renders this copy. Keys are dotted and flat (no nesting) so
 * `t("settings.nav.general")` stays a checked literal.
 */
import type { PluralCategory, PluralVariantKey } from "../plural";

export const en = {
  "copy.button": "Copy",
  "copy.copied": "Copied",
  "copy.notCopied": "Not copied",
  "copy.answer": "Copy answer",
  "copy.answerCopied": "Answer copied",
  "copy.answerNotCopied": "Could not copy answer",
  "copy.code": "Copy code",
  "copy.codeCopied": "Code copied",
  "copy.codeNotCopied": "Could not copy code",
  "models.enabledCount": "{enabled} of {total}",
  "models.count": "{count} models",
  "models.count_one": "{count} model",
  "models.count_other": "{count} models",
  "providers.manageKey": "Manage API key",
  "providers.replaceKey": "Replace or remove the saved API key for {name}.",
  "providers.saveKey": "Save an API key locally for {name}.",
  "providers.anthropicKeyBilling":
    "An Anthropic API key is billed separately from a Claude plan. Using your Claude plan here is not available yet. Anthropic keeps a conversation in memory for up to an hour after its last use, so that the next answer starts sooner.",
  "providers.bridgeUnavailable": "Desktop bridge is not available.",
  "providers.invalidUrl": "Base URL must start with http:// or https://",
  "providers.selectModel": "Select at least one model.",
  "providers.requiredId": "Provider ID is required.",
  "providers.idFormat": "Use lowercase letters, digits, and dashes (max 64 chars).",
  "providers.idInUse": 'Provider ID "{trimmed}" is already in use.',
  "mcp.globalConfig": "your global mcp.json",
  "mcp.remove":
    'Remove MCP server "{name}"? If you also use the Pi command-line tool, it is removed there too.',
  "mcp.removeHidden":
    "{question} Its hidden settings (environment variables, headers, sign-in config) are deleted too.",
  "ui.customEndpoints": "Custom endpoints",
  "ui.addOpenAICompatibleEndpointsOllamaVLLMOrYourOwnServerStoredIn":
    "Add OpenAI-compatible endpoints (Ollama, vLLM, or your own server). Stored in ~/.pi/agent/models.json.",
  "ui.noCustomEndpointsYet": "No custom endpoints yet.",
  "ui.addEndpoint": "Add endpoint",
  "ui.registerALocalOrCustomOpenAICompatibleServer":
    "Register a local or custom OpenAI-compatible server.",
  "ui.editCustomEndpoint": "Edit custom endpoint",
  "ui.addCustomEndpoint": "Add custom endpoint",
  "ui.configureAnOpenAICompatibleServerTheEndpointAndAPIKeyAreStored":
    "Configure an OpenAI-compatible server. The endpoint and API key are stored in plaintext at",
  "ui.providerID": "Provider ID",
  "ui.lowercaseLettersDigitsAndDashesCannotBeChangedLater":
    "Lowercase letters, digits, and dashes. Cannot be changed later.",
  "ui.baseURL": "Base URL",
  "ui.includeThe": "Include the ",
  "ui.suffixOllama": " suffix. Ollama: ",
  "ui.vllm": ". vLLM: ",
  "ui.vllmPassThroughOllamaLeaveBlank": "vLLM: pass through; Ollama: leave blank",
  "ui.requiredByTheStorageFormatForVLLMStartedWith":
    "Required by the storage format. For vLLM started with ",
  "ui.enterThatKeyForOllamaOrOtherServersWithoutAuthLeaveBlank":
    ", enter that key. For Ollama or other servers without auth, leave blank and a placeholder is saved.",
  "ui.detecting": "Detecting…",
  "ui.detectModels": "Detect models",
  "ui.toolCallingIsRequiredSmallerModels7BOftenDoNotEmitOpenAI":
    "Tool calling is required. Smaller models (< 7B) often do not emit OpenAI-style function calls cleanly.",
  "ui.saveChanges": "Save changes",
  "ui.clickDetectModelsOrTypeAModelIDBelowToAddOne":
    "Click “Detect models” or type a model ID below to add one manually.",
  "ui.enableValue3": "Enable {id}",
  "ui.addModelIDManually": "Add model ID manually",
  "ui.add": "Add",
  "ui.servers": "Servers",
  "ui.sharedWithPiInTheTerminalValuePlusThisProjectSPi":
    "From {globalConfigPath} and this folder's .pi/mcp.json. The Pi command-line tool uses the same files.",
  "ui.noMCPServersYetServersComeFromValueWhichPiInThe":
    "No MCP servers yet. Servers come from {globalConfigPath}. Connection status and sign-in show in threads: type /mcp.",
  "ui.codeMode": "Code mode",
  "ui.alwaysOn": "Always on",
  "ui.letsTheModelRunScriptsThatCallToolsTurningItOnAlso":
    "Lets the model run scripts that call tools. Turning it on also applies to open threads; turning it off applies to new threads. Off, Mahoraga turns it on when an MCP server needs it.",
  "ui.codeModeAlwaysOn": "Code mode always on",
  "ui.thisProjectValue": "This project · {target}",
  "ui.enableValue4": "Enable {name}",
  "ui.addServer": "Add server",
  "ui.savedToValue": "Saved to {configPath}.",
  "ui.name": "Name",
  "ui.serverName": "Server name",
  "ui.whatItDoes": "What it does",
  "ui.optionalPiTellsTheModelAboutTheServerWithIt":
    "Optional. Mahoraga tells the model about the server with it.",
  "ui.serverDescription": "Server description",
  "ui.searchesTheTeamSDocs": "Searches the team's docs",
  "ui.type": "Type",
  "ui.serverType": "Server type",
  "ui.command": "Command",
  "ui.startedOnThisMachineForEachThread": "Started on this machine for each thread.",
  "ui.serverCommand": "Server command",
  "ui.arguments": "Arguments",
  "ui.separatedBySpacesQuoteAnArgumentThatContainsSpaces":
    "Separated by spaces; quote an argument that contains spaces.",
  "ui.serverArguments": "Server arguments",
  "ui.aStreamableHTTPServerIfItNeedsASignInTypeMcp":
    "A streamable HTTP server. If it needs a sign-in, type /mcp login in a thread.",
  "ui.serverURL": "Server URL",
  "ui.openThreadsReloadToStartItAddEnvOrHeadersInThe":
    "Open threads reload to start it. Add env or headers in the file itself.",
  "ui.defaultModel": "Default model",
  "ui.usedForNewThreads": "Used for new threads.",
  "ui.reasoning": "Reasoning",
  "ui.defaultReasoningEffortForNewThreads": "Default reasoning effort for new threads.",
  "screenModel.title": "Screen model",
  "screenModel.same": "Same as chat",
  "screenModel.sameDescription":
    "Works your Mac's screen. Pictures of your screen go to the model each chat uses.",
  "screenModel.otherDescription":
    "Works your Mac's screen for every chat. Pictures of your screen go to {company}. Your chat's model gets only a short written report.",
  "screenModel.notConnected":
    "{model} is not connected, so screen work will not run. Connect it again, pick another model, or choose Same as chat.",
  "ui.yourDefaultModelValueValueIsTurnedOffOrItsProviderIs":
    "Your default model ({defaultProvider}/{defaultModelId}) is turned off or its provider is not connected. Choose a new default.",
  "ui.enabledModels": "Enabled models",
  "ui.searchModels": "Search models",
  "ui.onlyEnabledModelsAppearInModelPickers": "Only enabled models appear in model pickers.",
  "ui.noConnectedModelsAvailableYetConnectAProviderToAddModels":
    "No connected models available yet. Connect a provider to add models.",
  "ui.noConnectedModelsMatchValue": "No connected models match “{value}”.",
  "ui.enableValue5": "Enable {pattern}",
  "ui.notConnected": "Not connected",
  "ui.connectAProvider": "Connect a provider",
  "ui.modelsFromProvidersYouHaveNotSignedInTo": "Models from providers you have not signed in to.",
  "ui.showValueModels": "Show {length} models",
  "ui.default": "Default",
  "ui.images": "Images",
  "ui.needsAttention": "Needs attention",
  "ui.yourDefaultModelUsesThisProviderButItIsNotConnected":
    "Your default model uses this provider, but it is not connected.",
  "ui.connected": "Connected",
  "ui.piPicksModelsFromConnectedProvidersFirst":
    "Mahoraga picks models from connected providers first.",
  "ui.noProvidersConnectedYetSignInOrAddAnAPIKeyBelow":
    "No providers connected yet. Sign in or add an API key below.",
  "ui.available": "Available",
  "ui.searchProviders": "Search providers",
  "ui.signInWithOAuthOrSaveAnAPIKeyToConnectA": "Sign in or save an API key to connect a provider.",
  "ui.noProvidersMatchValue": "No providers match “{value}”.",
  "ui.everyProviderIsConnected": "Every provider is connected.",
  "ui.showValueMore2": "Show {hiddenAvailableCount} more",
  "ui.valueAPIKey": "{name} API key",
  "ui.enterAPIKey": "Enter API key",
  "ui.removeSavedKey": "Remove saved key",
  "ui.saveKey": "Save key",
  "settings.workspace.label": "Workspace",
  "windowControls.label": "Window controls",
  "windowControls.minimize": "Minimize window",
  "windowControls.maximize": "Maximize or restore window",
  "windowControls.close": "Close window",
  "newThread.label": "New thread",
  "newThread.title": "What would you like to do?",
  "newThread.placeholder": "Ask a question or describe a task. Type / for commands",
  "newThread.examples": "Things to try",
  "newThread.example.ask": "Help me plan my week",
  "newThread.example.files": "Tell me what is in this folder",
  "newThread.example.command": "Check how much disk space is free",
  "newThread.example.screen": "Work out 18% of 240 in Calculator",
  "composer.diskFull":
    "There is no room left on the disk, so the end of this chat may not be saved yet. Make some room, then send your next message.",
  "timeline.unreportedStep":
    "No result was saved for this step, so it is not known whether it ran. Check before doing it again.",
  "palette.placeholder": "Search chat titles, workspaces and actions",
  "sidebar.search": "Search",
  "timeline.held.said-no": "You said no",
  "timeline.held.level": "Not allowed at {level}",
  "timeline.held.nobody-to-ask": "Nobody to ask",
  "timeline.held.nobody-answered": "Nobody answered",
  "timeline.held.not-run": "Not run",
  "timeline.unanswered": "No answer was saved for this message.",
  "timeline.stoppedAnswer": "The answer was stopped here.",
  "queued.notSent":
    "Not sent, because the agent was stopped or Mahoraga closed. Send it or delete it.",
  "queued.unsure":
    "Mahoraga closed while this was being sent, so it is not known whether it was. Check before you send it again.",
  "queued.send": "Send",
  "sidebar.unsent": "Messages wait in this chat until you send or delete them.",
  "forkWindow.notDone": "Nothing was forked.",
  "forkWindow.unsure":
    "Nothing was forked, because it is not certain which saved message this is. Restart Mahoraga and try again.",
  "forkWindow.begun": "The new thread is already being made. It opens when it is ready.",
  "historyWindow.notDone": "The branch was not switched.",
  "historyWindow.begun":
    "The branch is already being switched. This window closes when that is done.",
  "queued.sendNow": "Send now",
  "queued.sendNowHint": "The agent reads it after its current step.",
  "emptyCanvas.eyebrow": "Folder",
  "emptyCanvas.folderBody":
    "Create a thread for this folder, then switch between threads from the sidebar.",
  "emptyCanvas.newThread": "New thread",
  "emptyCanvas.noFolderTitle": "Open a folder to start",
  "emptyCanvas.noFolderBody":
    "Add a folder to organize your threads and switch between them from the sidebar.",
  "emptyCanvas.openFolder": "Open folder",
  "sidebar.noFoldersTitle": "No folders yet",
  "sidebar.noFoldersBody": "Open a folder to start organizing your threads.",
  "sidebar.openFirstFolder": "Open first folder",
  "historyWindow.eyebrow": "Thread history",
  "historyWindow.titleBrowse": "Browse branches",
  "historyWindow.titleSwitch": "Switch branch",
  "historyWindow.close": "Close thread history",
  "historyWindow.loading": "Loading thread history…",
  "historyWindow.searchLabel": "Search thread history",
  "historyWindow.searchPlaceholder": "Search visible history",
  "historyWindow.metaSearching": "Search expands matching branches.",
  "historyWindow.metaRecent": "Opens at the most recent messages.",
  "historyWindow.metaSelect": "Select a point to branch from.",
  "historyWindow.empty": "No matching messages.",
  "historyWindow.hint":
    "Selecting one of your messages reopens it in the message box. Selecting any other point jumps directly there.",
  "historyWindow.alreadyHere": "Already here",
  "historyWindow.continue": "Continue",
  "historyWindow.summaryPrompt":
    "You're leaving the current branch. Choose whether Mahoraga should summarize the earlier path before switching.",
  "historyWindow.noSummary": "No summary",
  "historyWindow.noSummaryDesc": "Jump immediately with no branch summary.",
  "historyWindow.summarize": "Summarize",
  "historyWindow.summarizeDesc": "Generate a branch summary before switching.",
  "historyWindow.summarizeCustom": "Summarize with custom prompt",
  "historyWindow.summarizeCustomDesc": "Provide extra instructions for the summary.",
  "historyWindow.customLabel": "Custom summary instructions",
  "historyWindow.customPlaceholder":
    "Focus the summary on decisions, changed files, and unresolved risks.",
  "historyWindow.switching": "Switching branches…",
  "historyWindow.leaveAsIs": "The current branch will be left as-is.",
  "historyWindow.attachSummary": "The summary will be attached to the branch you switch to.",
  "historyWindow.back": "Back",
  "historyWindow.switchingButton": "Switching…",
  "forkWindow.eyebrow": "Fork conversation",
  "forkWindow.title": "Start a new thread",
  "forkWindow.close": "Close fork window",
  "forkWindow.copy":
    "Forks the conversation up to and including this response into a new sidebar thread with an empty message box, so you can continue it in a different direction. The original thread stays untouched.",
  "forkWindow.environmentLabel": "Fork destination",
  "forkWindow.sameFolder": "Same folder",
  "forkWindow.newWorktree": "New worktree",
  "forkWindow.hintWorktree": "A fresh worktree is created and the forked thread opens there.",
  "forkWindow.hintLocal": "The forked thread opens in the same folder as the original.",
  "forkWindow.forking": "Forking…",
  "forkWindow.confirm": "Fork thread",
  "taskEditor.notDone": "The task was not saved.",
  "taskEditor.begun": "The task is already being saved. This window closes when that is done.",
  "taskEditor.create": "Set up scheduled task",
  "taskEditor.edit": "Edit scheduled task",
  "taskEditor.close": "Close",
  "taskEditor.kept": "You wrote this last time. It is not saved yet.",
  "taskEditor.notStored":
    "What you write here could not be stored. Save the task before you close this window of Mahoraga, or it is lost.",
  "taskEditor.startOver": "Start over",
  "taskEditor.keptChanges": "You changed this last time. The changes are not saved yet.",
  "taskEditor.undoChanges": "Undo the changes",
  "taskEditor.title": "Title",
  "taskEditor.titleExample": "Weekly status",
  "taskEditor.instruction": "Instructions",
  "taskEditor.instructionExample": "What should Mahoraga do when this runs?",
  "taskEditor.workspace": "Workspace",
  "taskEditor.selectWorkspace": "Select a workspace",
  "taskEditor.runsIn": "Runs in",
  "taskEditor.newThread": "New thread for this task",
  "taskEditor.existingThread": "Existing thread",
  "taskEditor.selectThread": "Select a thread",
  "taskEditor.frequency": "Frequency",
  "taskEditor.daily": "Daily",
  "taskEditor.weekly": "Weekly",
  "taskEditor.interval": "Interval",
  "taskEditor.once": "Once",
  "taskEditor.onceAt": "Run at",
  "taskEditor.time": "Time",
  "taskEditor.days": "Days",
  "taskEditor.minutes": "Every (minutes)",
  "taskEditor.openChat": "Open chat",
  "taskEditor.cancel": "Cancel",
  "taskEditor.save": "Save",
  "taskEditor.createIt": "Create",
  "taskEditor.need.title": "Give the task a title.",
  "taskEditor.need.instruction": "Write what Mahoraga should do.",
  "taskEditor.need.workspace": "Choose a workspace.",
  "taskEditor.need.anyWorkspace": "Open a folder in Mahoraga first. A task needs one to run in.",
  "taskEditor.need.thread": "Choose a thread.",
  "taskEditor.need.otherThread": "This thread already has a scheduled task. Choose another one.",
  "taskEditor.need.dateTime": "Enter a full date and time.",
  "taskEditor.need.laterTime": "This time has passed. Choose a later one.",
  "taskEditor.need.time": "Enter a full time, hours and minutes.",
  "taskEditor.need.day": "Choose at least one day.",
  "taskEditor.need.minutes": "Enter a whole number of minutes, from 1 to {max} (one week).",
  "scheduledTasks.whenTheyRun":
    "Tasks run only while Mahoraga is open, not after you quit it. If a task was due meanwhile, it runs once, as soon as you open Mahoraga again.",
  "endpointWindow.notDone": "The endpoint was not saved.",
  "endpointWindow.begun":
    "The endpoint is already being saved. This window closes when that is done.",
  "screenBar.working": "Using the screen…",
  "screenBar.open": "Show Mahoraga",
  "screenBar.stop": "Stop",
  "screenBar.missedStop": "Not stopped. Press Stop again.",
  "stoppedScreen.why":
    "Freefall is not taking steps. Most likely someone stopped it, with Esc twice or its Stop button.",
  "stoppedScreen.reopen": "Reopen Freefall to continue",
  "stoppedScreen.reopening": "Reopening Freefall…",
  "stoppedScreen.open": "Freefall is open again. Tell the agent to go on.",
  "stoppedScreen.failed": "Freefall could not be reopened from here. Setup shows what it needs.",
  "stoppedScreen.setup": "Open setup",
  "crashNotice.text":
    "This window crashed and is back. What you had not sent may be missing: your last words, comments, or a message for a new thread.",
  "crashNotice.dismiss": "Dismiss",
  "lostScreen.failed": "Freefall is not connected, so the agent cannot use your screen.",
  "lostScreen.stopped": "Freefall is closed, so the agent cannot use your screen.",
  "lostScreen.needs-permission":
    "Freefall is waiting for a permission from macOS, so the agent cannot use your screen.",
  "lostScreen.unproven":
    "Freefall is connected, but has not shown yet that it may use your screen, so the agent cannot use it.",
  "lostScreen.dismiss": "Dismiss",
  "secondarySurface.backToApp": "Back to app",
  "secondarySurface.sectionsLabel": "{title} sections",
  "secondarySurface.searchLabel": "Search {title}",
  "secondarySurface.searchPlaceholder": "Search",
  "secondarySurface.noMatches": "No matches for “{query}”",
  "settings.title": "Settings",
  "settings.thisWorkspace": "this workspace",
  "settings.selectWorkspace.title": "Select a workspace",
  "settings.selectWorkspace.body":
    "Providers and models are set per workspace. Choose one, or open a folder first.",
  "settings.selectWorkspaceFirst": "Select a workspace first.",
  "settings.nav.general": "General",
  "settings.nav.appearance": "Appearance",
  "settings.nav.notifications": "Notifications",
  "settings.nav.shortcuts": "Keyboard shortcuts",
  "settings.nav.providers": "Providers",
  "settings.nav.models": "Models",
  "settings.nav.mcp": "MCP servers",
  "settings.nav.customize": "Skills and extensions",
  "settings.group.app": "App",
  "settings.group.agent": "Agent",
  "settings.group.customize": "Customize",
  "settings.section.general.description": "App and runtime defaults.",
  "settings.section.appearance.description":
    "Choose light, dark or system mode and a color preset.",
  "settings.section.notifications.description": "Choose which background events alert you.",
  "settings.section.shortcuts.description": "Shortcuts available across the app.",
  "settings.section.providers.description":
    "Connect providers and manage sign-ins and API keys for {workspace}.",
  "settings.section.models.description":
    "Choose the default model and which models appear in pickers.",
  "settings.section.mcp.description":
    "Add, remove and switch the MCP servers Mahoraga connects in each thread.",
  "settings.general.groupAgent": "Agent",
  "settings.general.modelScope.title": "Model settings scope",
  "settings.general.modelScope.description":
    "Apply the default model and enabled models everywhere, or set them for each folder.",
  "settings.general.modelScope.label": "Model settings scope",
  "settings.general.modelScope.appGlobal": "App global",
  "settings.general.modelScope.perRepo": "Per folder",
  "settings.general.skillCommands.title": "Skill slash commands",
  "settings.general.skillCommands.description":
    "Offer each skill as a slash command in the composer.",
  "settings.general.skillCommands.label": "Enable skill slash commands",
  "settings.general.groupTerminal": "Terminal",
  "settings.general.shell.title": "Shell",
  "settings.general.shell.description":
    "The shell the integrated terminal starts. Leave blank to use your login shell.",
  "settings.general.shell.label": "Shell of integrated terminal",
  "settings.general.setup.group": "Setup",
  "settings.general.setup.title": "First-launch setup",
  "settings.general.setup.description":
    "Connect a model, turn on screen control and choose a permission level, in one place.",
  "settings.general.setup.open": "Open setup",
  "settings.general.logs.group": "Logs",
  "settings.general.logs.title": "Log of each run",
  "settings.general.logs.description":
    "What the app did, for finding out what went wrong. No keys and no message text. Kept on this Mac for two weeks.",
  "settings.general.logs.open": "Open log folder",
  "settings.appearance.groupTheme": "Theme",
  "settings.appearance.themeLabel": "Theme",
  "settings.appearance.mode.system": "System",
  "settings.appearance.mode.light": "Light",
  "settings.appearance.mode.dark": "Dark",
  "settings.appearance.language.title": "Language",
  "settings.appearance.language.description":
    "Follow the system language, or pick the language Mahoraga shows.",
  "settings.appearance.language.label": "Language",
  "settings.appearance.language.system": "Follow system",
  "settings.appearance.colorPreset.title": "Color preset",
  "settings.appearance.colorPreset.label": "Color preset",
  "settings.appearance.transparency.title": "Window transparency",
  "settings.appearance.transparency.description":
    "Let desktop colors show through supported surfaces.",
  "settings.appearance.transparency.label": "Window transparency",
  "settings.appearance.preset.default": "The Mahoraga palette.",
  "settings.appearance.preset.catppuccin": "Soft pastel Latte and Mocha variants.",
  "settings.appearance.preset.tokyo-night": "A cool editor palette with a bright Day variant.",
  "settings.appearance.preset.nord": "Low-contrast arctic neutrals and blue accents.",
  "settings.appearance.preset.dracula": "Dracula and its official Alucard light variant.",
  "settings.appearance.preset.gruvbox": "Warm retro contrast.",
  "settings.appearance.preset.github": "GitHub-style light and dark surfaces.",
  "settings.appearance.preset.vscode": "Familiar editor colours with blue accents.",
  "settings.notifications.groupSystem": "System",
  "settings.notifications.groupSystem.description":
    "macOS decides whether Mahoraga can show desktop notifications at all.",
  "settings.notifications.access.title": "macOS notification access",
  "settings.notifications.access.enabled": "Enabled",
  "settings.notifications.access.turnedOff": "Turned off",
  "settings.notifications.access.notEnabled": "Not enabled yet",
  "settings.notifications.access.unavailable": "Unavailable",
  "settings.notifications.access.notKnown": "Not known",
  "settings.notifications.access.checking": "Checking…",
  "settings.notifications.access.descriptionGranted":
    "macOS will allow Mahoraga to show desktop notifications for background thread updates.",
  "settings.notifications.access.descriptionDenied":
    "macOS notifications are turned off for Mahoraga. Enable them in System Settings to receive background completion alerts.",
  "settings.notifications.access.descriptionDefault": "macOS has no answer from you yet.",
  "settings.notifications.access.descriptionUnsupported":
    "Desktop notifications are unavailable on this system.",
  "settings.notifications.access.descriptionUnknown":
    "Mahoraga could not find out from macOS whether it may show notifications.",
  "settings.notifications.access.descriptionChecking":
    "Checking whether macOS notifications are available for Mahoraga.",
  "settings.notifications.turnOn.title": "Turn on notifications",
  "settings.notifications.turnOn.descriptionAsk":
    "Mahoraga asks when work first goes on in the background. You can also ask now, and then answer in System Settings too.",
  "settings.notifications.turnOn.descriptionAsked":
    "Mahoraga has asked macOS and cannot ask again right now. If the question is gone, turn notifications on in System Settings.",
  "settings.notifications.turnOn.descriptionOpen":
    "macOS notifications are already turned off for Mahoraga. Open System Settings to enable them again.",
  "settings.notifications.turnOn.descriptionUnknown":
    "Check again, or see in System Settings whether they are on.",
  "settings.notifications.turnOn.check": "Check again",
  "settings.notifications.turnOn.ask": "Ask macOS",
  "settings.notifications.turnOn.openSettings": "Open System Settings",
  "settings.notifications.groupInApp": "In-app alerts",
  "settings.notifications.groupInApp.description":
    "Choose which background events should try to notify once macOS access is enabled.",
  "settings.notifications.completion.title": "Background completion",
  "settings.notifications.completion.description": "Notify when a background session finishes.",
  "settings.notifications.failures.title": "Background failures",
  "settings.notifications.failures.description": "Notify when a background session fails.",
  "settings.notifications.attention.title": "Needs input or approval",
  "settings.notifications.attention.description": "Notify when input is needed to continue.",
  "settings.shortcuts.groupApp": "App",
  "settings.shortcuts.groupThreads": "Threads",
  "settings.shortcuts.groupComposer": "Composer",
  "settings.shortcuts.groupWorkbench": "Workbench",
  "settings.shortcuts.commandPalette": "Command palette",
  "settings.shortcuts.goToFile": "Go to file",
  "settings.shortcuts.openSettings": "Open settings",
  "settings.shortcuts.toggleSidebar": "Toggle sidebar",
  "settings.shortcuts.toggleSidePanel": "Toggle side panel",
  "settings.shortcuts.newWindow": "New window",
  "settings.shortcuts.newThread": "New thread",
  "settings.shortcuts.switchRecent": "Switch to recent thread",
  "settings.shortcuts.cycleThreads": "Cycle through threads",
  "settings.shortcuts.findInThread": "Find in thread",
  "settings.shortcuts.send": "Send message, or queue it during a run",
  "settings.shortcuts.steer": "Steer the running agent",
  "settings.shortcuts.newLine": "New line",
  "settings.shortcuts.stop": "Stop the running agent",
  "settings.shortcuts.toggleTerminal": "Toggle terminal",
  "settings.shortcuts.newTerminalTab": "New terminal tab",
  "settings.shortcuts.toggleReview": "Toggle review",
  "settings.shortcuts.switchSidePanelTab": "Switch to side panel tab",
  "settings.shortcuts.closeWorkbenchTab": "Close workbench tab",
  "settings.controls.choose": "Choose…",
  "settings.thinking.off": "Off",
  "settings.thinking.minimal": "Minimal",
  "settings.thinking.low": "Low",
  "settings.thinking.medium": "Medium",
  "settings.thinking.high": "High",
  "settings.thinking.xhigh": "Extra High",
  "settings.thinking.max": "Max",
  "settings.provider.status.oauth": "Sign-in · connected",
  "settings.provider.status.authFile": "API key · connected",
  "settings.provider.status.env": "Environment variable · connected",
  "settings.provider.status.externalConnected": "Configured externally · connected",
  "settings.provider.status.configureExternally": "Configure externally",
  "settings.provider.status.oauthOrApiKey": "Sign-in or API key",
  "settings.provider.status.oauthOnly": "Sign-in",
  "settings.provider.status.apiKey": "API key",
  "settings.provider.status.builtIn": "Built in",
  "settings.provider.action.logout": "Logout",
  "settings.provider.action.login": "Login",
  "settings.provider.action.manage": "Manage",
  "settings.provider.action.setApiKey": "Set API key",
  "settings.common.remove": "Remove",
  "settings.common.edit": "Edit",
  "settings.common.cancel": "Cancel",
  "setup.title": "Set up Mahoraga",
  "setup.intro": "A few short steps, and you can start chatting.",
  "setup.step": "Step {number}",
  "setup.step.done": "Step {number}, done",
  "setup.folder.title": "Choose a folder to work in",
  "setup.folder.body":
    "The agent starts here. It can work in other folders too, as far as your permission level allows.",
  "setup.folder.choose": "Choose folder",
  "setup.folder.change": "Choose a different folder",
  "setup.model.title": "Connect a model",
  "setup.model.body":
    "An API key is a secret code that lets Mahoraga use your AI account. Your provider may charge for usage. Paste your key below. We test it before saving it.",
  "setup.model.getKey": "Get a key from {name}",
  "setup.model.openKeyPageFailed": "Couldn’t open your browser. Try opening {url} yourself.",
  "setup.model.needsFolder": "Choose a folder in step 1 first.",
  "setup.model.provider": "Provider",
  "setup.model.key": "{name} API key",
  "setup.model.anyKey": "API key",
  "setup.model.connect": "Connect",
  "setup.model.connecting": "Trying the key…",
  "setup.model.signIn": "Sign in to {name} instead",
  "setup.model.signingIn": "Waiting for sign-in…",
  "setup.model.connected": "Connected. New chats use {name}.",
  "setup.screenModel.title": "Use a different model for the screen (optional)",
  "setup.screenModel.more":
    "The list has your connected models that can see pictures. To add another company's model, connect it in Settings > Providers.",
  "setup.screen.title": "Let it use your screen",
  "setup.screen.body":
    "Optional. Turn on Freefall for each of these in System Settings. If Freefall is not in a list, press + there and pick it from Applications. If macOS asks to quit and reopen it, say yes.",
  "setup.screen.choose":
    "Optional. Mahoraga uses Freefall for this. Pick how it may work, and Mahoraga sets it up for you.",
  "setup.screen.screen-recording": "Screen Recording",
  "setup.screen.screen-recording.why": "See what is on your screen",
  "setup.screen.accessibility": "Accessibility",
  "setup.screen.accessibility.why": "Click and type for you",
  "setup.screen.microphone": "Microphone",
  "setup.screen.microphone.why": "Only for talking to Freefall. It asks the first time you do.",
  "setup.screen.allowed": "Allowed",
  "setup.screen.allow": "Open {name} settings",
  "setup.screen.open": "Open Freefall",
  "setup.screen.restart": "Restart Freefall",
  "setup.screen.recover.chooseApps":
    "If you see “Choose Apps” in macOS, select only the app you want Freefall to control.",
  "setup.screen.recover":
    "Is Freefall already on for {names}? An update may leave an old copy listed. Select Freefall, press −, then press + and choose the copy that Mahoraga opens. If MAHORAGA_FREEFALL_APP is set, use only that copy. Otherwise, Mahoraga checks the system Applications folder first, then Applications in your home folder.",
  "setup.screen.recover.reopen":
    "Then quit Freefall and press {open} here. You do not need to allow anything else.",
  "setup.screen.install": "Install Freefall",
  "setup.screen.install.body":
    "Optional. Mahoraga uses Freefall for this, a separate free and open-source app.",
  "setup.screen.install.what":
    "Mahoraga downloads Freefall {version} (152 MB) from its makers on GitHub, checks that it is the exact file they published, and puts it in Applications.",
  "setup.screen.install.unsigned":
    "Apple has not checked Freefall. Installed this way, macOS does not show its usual warning about that.",
  "setup.screen.install.downloading": "Downloading Freefall… {percent}%",
  "setup.screen.install.checking": "Checking it and putting it in Applications…",
  "setup.screen.install.yourself": "Download it yourself instead",
  "setup.screen.outdated":
    "You have Freefall {version}. Mahoraga is made for {wanted} or later, so please update: quit Freefall, then put the new one in Applications in place of the old one.",
  "setup.screen.update": "Get Freefall {wanted}",
  "setup.screen.status.not-installed": "Freefall is not installed on this Mac.",
  "setup.screen.status.stopped": "Freefall is closed.",
  "setup.screen.unavailable": "We couldn’t check screen access. Close setup and try again.",
  "setup.screen.status.starting": "Starting Freefall…",
  "setup.screen.status.needs-permission": "Freefall is waiting for permission.",
  "setup.screen.status.ready": "Ready. Your chats can use the screen.",
  "setup.screen.practising":
    "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, pick a mode below.",
  "setup.screen.unconfirmed":
    "Freefall is connected, but has not said which mode it is in, so your chats may not be able to use the screen. If this stays, pick a mode below.",
  "setup.screen.unproven":
    "Freefall is connected, but has not shown yet that it may use your screen. Check that it is on for Screen Recording and Accessibility.",
  "setup.screen.mode": "Freefall’s mode",
  "setup.screen.mode.why":
    "Drive (recommended) uses your real mouse and keyboard; Esc twice stops it. Background leaves them to you, but does not work in every app.",
  "setup.screen.drive.why": "Uses your real mouse and keyboard. Esc twice stops it.",
  "setup.screen.drive.switch": "Drive uses your real mouse and keyboard. Esc twice stops it.",
  "setup.screen.background.why":
    "Leaves your mouse and keyboard to you, but does not work in every app.",
  "setup.screen.guide.why": "Points at things, but never clicks or types.",
  "setup.screen.shares":
    "Pictures of your screen go only to the model you choose in Mahoraga. Freefall itself sends nothing.",
  "setup.screen.restarts": "Changing this restarts Freefall.",
  "setup.screen.useDrive": "Turn on Drive",
  "setup.screen.useBackground": "Use Background",
  "setup.screen.mode.drive": "Drive is on",
  "setup.screen.mode.background": "Background is on",
  "setup.screen.mode.guide": "Guide is on",
  "setup.builtIn.body":
    "Optional: you can chat without them. You turn each one on in System Settings, under the name in its row.",
  "setup.builtIn.screenRecording": "Screen Recording",
  "setup.builtIn.screenRecording.why": "See what is on your screen",
  "setup.builtIn.appControl": "App control",
  "setup.builtIn.appControl.why": "Click and type for you",
  "setup.builtIn.state.on": "Allowed",
  "setup.builtIn.state.all_apps": "Allowed",
  "setup.builtIn.state.off": "Off",
  "setup.builtIn.state.none": "Off",
  "setup.builtIn.state.per_app": "Only some apps",
  "setup.builtIn.state.unknown": "Not known",
  "setup.builtIn.listedAs": "Listed as “{listedAs}”",
  "setup.builtIn.commands":
    "With this on, commands that run in Mahoraga can take pictures of your screen too, without asking.",
  "setup.builtIn.how": "On macOS 27, press the button, and then:",
  "setup.builtIn.how.find":
    "In “System & App Protection Override”, press + and look under “Recently Requested”.",
  "setup.builtIn.how.pick": "Pick “{listedAs}”.",
  "setup.builtIn.how.choose":
    "Choose “Bypass System Protections”, not “Choose Apps”: with a list, the windows for opening and saving files stay out of reach.",
  "setup.builtIn.perApp":
    "With “Choose Apps”, macOS lets it use only the apps on your list. Other apps refuse, and saving or opening files through a window will not work. To change that, choose “Bypass System Protections” for “{listedAs}” in System Settings.",
  "setup.builtIn.problem.missing":
    "The screen driver is missing from this copy of Mahoraga. Install Mahoraga again.",
  "setup.builtIn.problem.not-built":
    "The screen driver is not built yet, and this Mahoraga runs from source. Run “node apps/desktop/scripts/build-screen-helper.mjs --from-source” in its folder once, then start Mahoraga again.",
  "setup.builtIn.problem.macos-too-old":
    "The screen driver needs macOS {needs} or later. Update macOS in System Settings.",
  "setup.builtIn.problem.refused":
    "The screen driver did not start: it cannot confirm that Mahoraga is unchanged. Quit and reopen Mahoraga. If that does not help, install it again.",
  "setup.builtIn.ask": "Allow {name}",
  "setup.builtIn.settings": "Open {name} settings",
  "setup.level.drive":
    "Drive lets the agent run commands, edit files and control the screen. Mahoraga checks commands and tool names. It asks each time it recognises risks like deleting, publishing or sending, but can miss actions inside scripts. Pick a lower level for more checks.",
  "setup.level.apart":
    "Freefall’s mode above is how it clicks. This level is whether the agent may click without asking you.",
  "setup.level.start":
    "The agent starts at “{level}”. You can change this any time beside the message box.",
  "setup.settings": "Open full settings",
  "setup.skip": "Skip for now",
  "setup.start": "Start chatting",
  "permissionLevel.title": "Permission level",
  "permissionLevel.body":
    "How much the agent may do before it has to ask you. A change applies from its next step, in every chat.",
  "permissionLevel.talk.short": "Talk: only chats",
  "permissionLevel.look.short": "Look: asks before any change",
  "permissionLevel.point.short": "Point: asks before any change",
  "permissionLevel.write.short": "Write: asks before it clicks",
  "permissionLevel.act.short": "Act: asks before it takes your mouse",
  "permissionLevel.drive.short": "Drive: acts on its own",
  "permissionLevel.locked":
    "MAHORAGA_LEVEL sets this to {level}. To choose here, restart Mahoraga without it.",
  "permissionLevel.talk": "Talk",
  "permissionLevel.talk.description":
    "Only chats: files, commands, your screen and every other tool are blocked.",
  "permissionLevel.look": "Look",
  "permissionLevel.look.description":
    "Reads files, runs commands that only read, and sees your screen; asks before anything else.",
  "permissionLevel.point": "Point",
  "permissionLevel.point.description":
    "Also points things out on your screen; asks before anything else.",
  "permissionLevel.write": "Write",
  "permissionLevel.write.description":
    "Also changes files, runs commands and uses other tools. Asks before clicking or typing and when it recognises risks like deleting, publishing or sending.",
  "permissionLevel.act": "Act",
  "permissionLevel.act.description":
    "Also clicks and types in apps in the background; asks before it takes over your mouse and keyboard.",
  "permissionLevel.drive": "Drive",
  "permissionLevel.drive.description":
    "Also takes over your mouse and keyboard. Asks each time it recognises risky actions or changes to its own settings. It can miss actions inside scripts.",
  "permissionLevel.drive.whole":
    "Changes files, runs commands, and uses your apps, mouse and keyboard on its own. Still asks when it recognises risky actions, but can miss some inside scripts.",
  "permissionLevel.now": "Permission level, {level}",
  "permissionLevel.applies": "A change counts from the agent’s next step, in every chat.",
  "permissionLevel.more": "More levels…",
  "permissionLevel.toDrive.title": "Let the agent act on its own?",
  "permissionLevel.toDrive.keep": "Keep {level}",
  "permissionLevel.toDrive.confirm": "Turn on Drive",
  "modelRefused.signIn": "{provider} says your sign-in cannot use {model}.",
  "modelRefused.chatGptSignIn": "{provider} says your ChatGPT sign-in cannot use {model}.",
  "modelRefused.apiKey": "{provider} says your API key cannot use {model}.",
  "modelRefused.pickAnother": "Choose another model below.",
  "modelRefused.switch": "Switch to {model}",
  "modelRefused.switchAndResend": "Switch to {model} and send again",
  "modelFailure.noKey": "{provider} has no key or sign-in here yet. Add one in Providers.",
  "modelFailure.keyRefused":
    "{provider} did not accept your key or sign-in. Check it in Providers.",
  "modelFailure.signInFailed":
    "{provider} could not renew your sign-in. Sign in again in Providers.",
  "modelFailure.notAllowed": "{provider} did not allow this request. Check your account there.",
  "modelFailure.noCredit":
    "{provider} says your credit or spending limit is used up. Check your account there.",
  "modelFailure.limitReached":
    "{provider} says you have reached your usage limit for now. Wait until it resets, or choose another model.",
  "modelFailure.tooManyRequests":
    "{provider} got too many requests in a short time and needs a moment.",
  "modelFailure.serverFailed": "{provider} has a problem right now and could not answer.",
  "modelFailure.notReached": "{provider} could not be reached. Check your internet connection.",
  "modelFailure.timedOut": "{provider} did not answer in time.",
  "modelFailure.brokeOff": "{provider} was cut off before the answer was complete.",
  "modelFailure.modelMissing":
    "{provider} says your account cannot use this model. Choose another one.",
  "modelFailure.needsRetention":
    "{provider} offers this model only where it may keep data for 30 days, and your organization or workspace has that turned off. Choose another one.",
  "modelFailure.tooLarge":
    "{provider} says this thread is too large for the model. Start a new one, or choose another model.",
  "modelFailure.declined": "{provider} declined to answer this message. Say it in other words.",
  "modelFailure.unknown": "No answer came, for a reason that Mahoraga does not recognize.",
  "modelFailure.retrying": "Mahoraga is trying again by itself…",
  "modelFailure.stepsDone":
    "The agent had already begun steps for your message, so it is not sent again. Write what should happen next.",
  "modelFailure.sendAgain": "Send again",
  "modelFailure.openProviders": "Open Providers",
  "modelFailure.details": "Details",
  "waitingAttachments.noRoom":
    "No room in this message for these pictures. They join when it is sent or when you remove others.",
  "waitingAttachments.remove": "Remove {name}",
  "models.notOffered.title": "Not available to you",
  "models.notOffered.description":
    "The provider does not let your current sign-in or key use these. Connect it again to check afresh.",
  "fileExplorer.label": "File explorer",
  "fileExplorer.filterLabel": "Filter files",
  "fileExplorer.filterPlaceholder": "Filter files…",
  "fileExplorer.refresh": "Refresh",
  "fileExplorer.loadFailed": "Couldn't load files",
  "fileExplorer.loading": "Loading files…",
  "fileExplorer.empty": "No files in this folder",
  "fileExplorer.noMatches": "No matching files",
  "fileExplorer.truncated": "The first {shown} of {total} files. Type more to find the others.",
} as const;

export type MessageKey = keyof typeof en;

/** The plain messages, without plural variants. */
export type RequiredMessageKey = Exclude<MessageKey, PluralVariantKey>;

/** Keys English gives plural forms to, e.g. `models.count` for `models.count_one`. */
type PluralBaseKey = MessageKey extends infer Key
  ? Key extends `${infer Base}_${PluralCategory}`
    ? Base
    : never
  : never;

/**
 * A plural form of one of those keys in any CLDR category, so a language with
 * `few` or `many` (Russian, Polish, Arabic) can add forms English does not have.
 */
export type PluralFormKey = `${PluralBaseKey}_${PluralCategory}`;

/**
 * Every plain key, values widened to `string`. Plural variants (`key_one`,
 * `key_few`, …) are optional because a language only defines the categories its
 * grammar has; `translate.ts` reuses the plain key for the ones it leaves out.
 * Other locales are typed `Partial<Messages>` and fall back to English.
 */
export type Messages = Record<RequiredMessageKey, string> &
  Partial<Record<MessageKey | PluralFormKey, string>>;

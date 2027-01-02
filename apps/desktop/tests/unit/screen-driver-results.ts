export const CHROME_WINDOWS =
  'Found 1 window(s).\n- Google Chrome (pid 1663) "Freefall lab" [window_id: 240] 940x724+293+85';

export const CHROME_READ =
  'window_id=240 pid=1663 elements=34 walk_ms=15 snapshot_id=s00000001 ui_tree_revision=1798751404232546\nelement_token for row [N] = s00000001:N (row [1] is "s00000001:1")\n\n- [0] AXWindow "Freefall lab - Google Chrome" [actions=[raise]]\n  - AXGroup "Freefall lab - Google Chrome"\n      - [1] AXButton "Back" [enabled=false actions=[press]]\n      - [2] AXButton "Forward" [enabled=false actions=[press]]\n      - [3] AXButton "Reload" [actions=[press]]\n      - [4] AXPopUpButton "View site information" [actions=[press]]\n      - [5] AXTextField "Address and search bar" = "127.0.0.1:49158/864a4b92e1902001725c3b75a984c06e87f8f5550eef360b/" [actions=[press]]\n      - [6] AXButton "Bookmark this tab" [actions=[press]]\n      - [7] AXButton "You" [actions=[press]]\n      - [8] AXPopUpButton "Chrome" [actions=[press]]\n    - [9] AXWebArea "Freefall lab"\n      - [10] AXStaticText = "COUNT: 20"\n      - [11] AXButton "Count up" [actions=[press]]\n      - [12] AXTextField "Lab text" [actions=[press]]\n      - [13] AXStaticText = "FRAME"\n      - [14] AXStaticText = "18494"\n    - [15] AXPopUpButton "Tab search" [actions=[press]]\n      - [16] AXRadioButton "Freefall lab - Memory usage - 32.6 MB" [actions=[press]]\n        - [17] AXButton "Close" [actions=[press]]\n    - [18] AXButton "New Tab" [actions=[press]]\n  - [19] AXButton [actions=[press]]\n  - [20] AXButton [help="this button also has an action to zoom the window" actions=[press,zoomwindow]]\n  - [21] AXButton [actions=[press]]\n- [22] AXMenuBar [actions=[cancel]] (menus collapsed: closed menus are not read; run an item with invoke_menu path, which lists a level\'s items when a segment is not found)\n  - [23] AXMenuBarItem "Apple" [actions=[cancel,press,pick]]\n  - [24] AXMenuBarItem "Chrome" [actions=[cancel,press,pick]]\n  - [25] AXMenuBarItem "File" [actions=[cancel,press,pick]]\n  - [26] AXMenuBarItem "Edit" [actions=[cancel,press,pick]]\n  - [27] AXMenuBarItem "View" [actions=[cancel,press,pick]]\n  - [28] AXMenuBarItem "History" [actions=[cancel,press,pick]]\n  - [29] AXMenuBarItem "Bookmarks" [actions=[cancel,press,pick]]\n  - [30] AXMenuBarItem "Profiles" [actions=[cancel,press,pick]]\n  - [31] AXMenuBarItem "Tab" [actions=[cancel,press,pick]]\n  - [32] AXMenuBarItem "Window" [actions=[cancel,press,pick]]\n  - [33] AXMenuBarItem "Help" [actions=[cancel,press,pick]]';

export const CLICKED =
  'Sent, effect not verified: performed AXPress on element [11] AXButton "Count up" in window 240 of pid 1663, in the background.';

export const TEXTEDIT_OPENED =
  '✅ Launched TextEdit (pid 1754) in the background.\n\nWindows:\n- "Untitled 2" [window_id: 367]\n- "Untitled" [window_id: 351]\n- "mahoraga-proof" [window_id: 258]\n- "mahoraga-saved" [window_id: 639]\n- "mahoraga-update" [window_id: 670]\n- (no title) [window_id: 264]\n- (no title) [window_id: 262]\n- (no title) [window_id: 257]\n- (no title) [window_id: 263]\n- (no title) [window_id: 261]\n→ Call get_window_state with this pid and a window_id to inspect.';

export const SHEET_WINDOWS =
  'Found 7 window(s).\n- TextEdit (pid 1754) "Untitled 3" [window_id: 718] 586x488+286+209\n- TextEdit (pid 1754) "Untitled 2" [window_id: 367] 586x488+199+122\n- TextEdit (pid 1754) "Untitled" [window_id: 351] 586x488+170+93\n- TextEdit (pid 1754) "mahoraga-proof" [window_id: 258] 586x488+140+63\n- TextEdit (pid 1754) "mahoraga-saved" [window_id: 639] 586x488+228+151\n- TextEdit (pid 1754) "mahoraga-update" [window_id: 670] 586x488+257+180\n- TextEdit (pid 1754) "Save" [window_id: 728] 458x267+350+300';

export const DOCUMENT_READ =
  'window_id=718 pid=1754 elements=15 walk_ms=6 snapshot_id=s00000002 ui_tree_revision=1798751406232338\nelement_token for row [N] = s00000002:N (row [1] is "s00000002:1")\n\n- [0] AXWindow "Untitled 3" [id=_NS:31 actions=[raise]]\n  - [1] AXTextArea [id=First Text View]\n  - [2] AXButton [actions=[press]]\n  - [3] AXButton [help="this button also has an action to zoom the window" actions=[press,zoomwindow]]\n  - [4] AXButton [actions=[press]]\n  - [5] AXMenuButton "Edited" (document actions) [enabled=false actions=[press]]\n  - AXStaticText = "—"\n- [6] AXMenuBar [id=_NS:834 actions=[cancel]] (menus collapsed: closed menus are not read; run an item with invoke_menu path, which lists a level\'s items when a segment is not found)\n  - [7] AXMenuBarItem "Apple" [actions=[cancel,press,pick]]\n  - [8] AXMenuBarItem "TextEdit" [id=_NS:839 actions=[cancel,press,pick]]\n  - [9] AXMenuBarItem "File" [id=_NS:861 actions=[cancel,press,pick]]\n  - [10] AXMenuBarItem "Edit" [id=_NS:887 actions=[cancel,press,pick]]\n  - [11] AXMenuBarItem "Format" [id=_NS:946 actions=[cancel,press,pick]]\n  - [12] AXMenuBarItem "View" [id=_NS:979 actions=[cancel,press,pick]]\n  - [13] AXMenuBarItem "Window" [id=_NS:989 actions=[cancel,press,pick]]\n  - [14] AXMenuBarItem "Help" [id=_NS:999 actions=[cancel,press,pick]]\n';

export const TYPED =
  '✅ wrote 12 character(s) with AXSelectedText on element [1] AXTextArea "" in window 718 of pid 1754, in the background. Seen: the field shows the text.';

export const SAVE_CHOSEN =
  "Sent, effect not verified: chose File > Save… in window 718 of pid 1754, in the background.";

export const SHEET_READ =
  'window_id=728 pid=1754 elements=9 walk_ms=2 snapshot_id=s00000004 ui_tree_revision=1798751407681192\nelement_token for row [N] = s00000004:N (row [1] is "s00000004:1")\n\n- [0] AXSheet (save) [id=save-panel actions=[raise]]\n    - AXStaticText = "Where:"\n    - [1] AXPopUpButton "Where:" = "Documents" [id=where popup actions=[press]]\n    - [2] AXDisclosureTriangle (show more options) [id=NS_OPEN_SAVE_DISCLOSURE_TRIANGLE actions=[press]]\n    - AXStaticText = "Save As:"\n    - [3] AXTextField "Save As:" = "Untitled 3" [id=saveAsNameTextField actions=[confirm]]\n    - AXStaticText = "Tags:"\n    - [4] AXTextField (tag editor) [id=_NS:8 actions=[confirm]]\n    - AXStaticText = "Plain Text Encoding:"\n    - [5] AXPopUpButton "Plain Text Encoding:" = "Unicode (UTF-8)" [id=_NS:10 help="Encoding to use if there is no encoding specified with the file." actions=[press]]\n    - [6] AXCheckBox "If no extension is provided, use “.txt”." [id=_NS:39 help="Automatically append “.txt” to the file name if no known file name extension is provided." actions=[press]]\n    - [7] AXButton "Cancel" [id=CancelButton actions=[press]]\n    - [8] AXButton "Save" [id=OKButton actions=[press]]\n';

export const NAMED =
  '✅ set the value to "mahoraga-host-1" with AXValue on element [3] AXTextField "" in window 728 of pid 1754, in the background. Seen: it shows the value. The app may not have taken the value: typed keys did not reach the field, so its value was written without them.';

export const PERMISSIONS =
  "✅ Accessibility: granted.\n✅ Screen Recording: granted.\n✅ Input Monitoring: granted.\nSecure Event Input: inactive.\nℹ️  Direct ScreenCaptureKit readiness was not probed because this is a staged or read-only check. Run `cua-driver permissions grant` to request and verify direct capture explicitly.\nℹ️  Embedded mode: status reflects the HOST app's TCC grant. If a permission is missing, the host must request it — the driver will not prompt.";

export const BATCH_DONE =
  'run_steps: 1/1 steps ok\n1. click ok: Sent, effect not verified: performed AXPress on element [11] AXButton "Count up" in window 240 of pid 1663, in the background.\nobservation: changed since s00000001: 0 added, 1 changed, 0 removed (below)\nwindow_id=240 pid=1663 elements=34 walk_ms=8 snapshot_id=s00000002 ui_tree_revision=1798752986160437\n\nsince s00000001: 0 added, 1 changed, 0 removed. Use element_tokens s00000002:N for + and ~ rows and unchanged rows; - ids are from s00000001.\n~ [10] AXStaticText = "COUNT: 22"\nInvalidated snapshots s00000001: their element_tokens are stale.';

export const SINCE_READ =
  'window_id=240 pid=1663 elements=34 walk_ms=8 snapshot_id=s00000003 ui_tree_revision=1798752986160437\n\nno change since s00000002; focused element is [12] AXTextField "Lab text". Rows and indices are as before; use snapshot_id s00000003 in element_tokens (s00000003:N).\nInvalidated snapshots s00000002: their element_tokens are stale.';

export const SENTENCES_VERSION = "0.91.0";

export const DONE_SENTENCES: Readonly<Record<string, readonly string[]>> = {
  hover: [
    "Sent, effect not verified: moved the pointer at (10, 20) [screen (110, 220)] in window 9 of pid 4, in the background.",
  ],
  set_agent_cursor: ["Updated cursor for session 'work'."],
  click: [
    CLICKED,
    '✅ performed AXPress on element [2] AXButton "OK" in window 9 of pid 4, in the background. Seen: AXValue 0 -> 1. The app had not returned yet; call get_window_state to see the result.',
    "Sent, effect not verified: double-clicked with ctrl held at (10, 20) [screen (110, 220)] in window 9 of pid 4, in the background.",
  ],
  drag: [
    "Sent, effect not verified: dragged to (500, 260) at (80, 160) [screen (391, 194)] in window 1464 of pid 19040, in the background.",
  ],
  scroll: [
    "Sent, effect not verified: scrolled down by 3 line(s) at (10, 20) [screen (110, 220)] in window 9 of pid 4, in the background.",
  ],
  type_text: [
    TYPED,
    "✅ wrote 5 character(s) with AXSelectedText in window 1464 of pid 19040, in the background. Seen: the field shows the text. The document is marked as edited.",
  ],
  press_key: [
    "Sent, effect not verified: pressed cmd+b in window 1464 of pid 19040, in the foreground. It brought another app to the front.",
    "Sent, effect not verified: performed the menu command Format > Font > Bold in window 1464 of pid 19040, in the background.",
  ],
  set_value: [NAMED],
  invoke_menu: [
    SAVE_CHOSEN,
    "Sent, effect not verified: performed the menu command TextEdit > Quit TextEdit in window 1271 of pid 1754, in the background.",
  ],
  launch_app: [TEXTEDIT_OPENED],
  select_browser_tab: ['{"pid":1663,"tab_ref":"tab_9f2c","window_id":240}'],
  set_window_frame: ["Set and verified the requested window frame."],
  clipboard_write: [
    "Clipboard write succeeded as text; inspect structuredContent.types before paste.",
  ],
  browser_prepare: [
    "browser_prepare: Launched a separate browser on a driver-owned profile and bound its window. Use target_id and tabs with browser_cdp.",
    "browser_prepare: Attached to the running browser. Bind its window with get_browser_state.",
    "browser_prepare: The app's DevTools endpoint is connected.",
  ],
  browser_cdp: ["ok"],
  bring_to_front: ["✅ Brought window 9 of pid 4 to the front."],
  kill_app: ["✅ Ended pid 4.", "✅ Asked the system to end pid 4."],
  set_config: ["Config updated: max_image_dimension=0"],
  agent_display: [
    "✅ Created display 7 at (1728, 0) 1920x1080.",
    "✅ Removed display 7.",
    "1 virtual display(s).\nDisplay 7: pid 4, window_id 9 has no available return display.",
  ],
  start_recording: ["✅ Recording started -> /tmp/recording"],
  stop_recording: ["✅ Recording stopped."],
  check_for_update: [
    "Up to date (cua-driver 0.91.0).",
    "Update available: cua-driver 0.92.0 (you have 0.91.0).",
  ],
};

export const KEYS_SENT = DONE_SENTENCES.press_key as readonly [string, string];

export const INTERRUPTED = "input interrupted: borrowed focus expired.";

const LOOK_FIRST = "It may have taken effect: read the target again before you repeat it.";

/** Errors that the driver can give once it had begun, by the file of its source that words them. */
export const MAY_HAVE_ACTED: Readonly<Record<string, readonly string[]>> = {
  "cua-driver-core/src/desktop_state/loan.rs": [
    INTERRUPTED,
    "input interrupted: target opened a modal window.",
    "input may have been sent, but restoring focus failed: unknown prior front process",
    "input may have been sent, but restoring focus failed: restore panicked",
    "input may have been sent; native focus cleanup still pending",
  ],
  "cua-driver-core/src/wire/refusal.rs": [
    `The browser did not confirm tab selection. Read the strip again before retrying. ${LOOK_FIRST}`,
    `only the first 3 of 12 characters arrived. ${LOOK_FIRST}`,
    `menu_path_unavailable: the menu item answered AX error -25204. ${LOOK_FIRST}`,
    `background_unavailable: the drag started a drag-and-drop session, which follows the real pointer, so nothing was dropped at the end point. ${LOOK_FIRST} Retry with delivery_mode:"foreground" if nobody is using this screen or the user agrees.`,
    `the click did not select the element (AXSelected None). [window_point=(1, 2) screen_point=(3, 4)] ${LOOK_FIRST}`,
  ],
  "cua-driver-core/src/wire/dispatch.rs": [
    "Unexpected output from click. The operation may have executed. Verify state before retrying. projection failed: missing field `effect`",
  ],
  "cua-driver-core/src/mcp_result.rs": [
    "internal output mismatch for click: tool advertises an output schema but returned no structured content; the tool may have executed. Verify state before retrying.",
    "internal result mismatch for click: tool result is not an object; the tool may have executed. Verify state before retrying.",
  ],
  "platform-macos/src/os/click/element.rs": [
    "AXUIElementPerformAction(AXPress) returned -25200.",
    "AXUIElementPerformAction(AXPress) returned -25204.",
    "AXUIElementPerformAction(AXOpen) returned -25205.",
    "AXUIElementPerformAction(AXShowMenu) returned -25206.",
  ],
  "platform-macos/src/os/guarded.rs": ["task error: task 12 panicked."],
  "cua-driver-core/src/browser/cdp.rs": [
    "CDP Runtime.evaluate timed out after 10s",
    "CDP socket closed during Page.navigate",
    "CDP Runtime.evaluate reply could not be decoded: EOF while parsing a value",
    "CDP Runtime.evaluate failed (-32000): Execution context was destroyed.",
    "CDP Runtime.evaluate failed (-32000): Inspected target navigated or closed",
  ],
};

export const DID_NOT_ACT: readonly string[] = [
  "Missing required string field: key",
  "No screenshot of window 9 in this session: it has not been read yet. Call get_window_state first.",
  "press_key: invalid arguments: missing field `key`",
  "AXUIElementPerformAction(AXPress) returned -25202.",
  "the panel closed before the key was sent.",
  "the pointer did not move: input interrupted: target closed.",
  "the panel closed after 0 of 3 scroll keys.",
  "CDP socket closed before Page.navigate",
  "CDP Runtime.evaluate failed (-32602): Invalid parameters",
  "prior desktop action has not released focus.",
];

export const NO_FOREGROUND =
  'foreground_unavailable: the window did not get the focus: window_id 1336 "" of the same app holds focus (an open dialog or panel); act on that window_id, or close it first. Nothing was done.';

export const NOT_KEY =
  'background_unavailable: the menus do not act on window 76548: window 76548 could not be confirmed as the app\'s key window (the app\'s focused window is None, its focused element is in window None), so no keys were sent: they could have gone to another window of the same app. Close the other window, or use delivery_mode:"foreground". Nothing was done. Retry with delivery_mode:"foreground" if nobody is using this screen or the user agrees.';

export const CALCULATOR = { pid: 64873, window_id: 102987 };

export const CALCULATOR_READ =
  'window_id=102987 pid=64873 size=460x816 elements=36 walk_ms=190 snapshot_id=s00000001 ui_tree_revision=1798826003212401 capture_id=capture_3f1bbd22e9684dbbb726c6a57c158c06_0000000000000000\nelement_token for row [N] = s00000001:N (row [1] is "s00000001:1")\n\n- [0] AXWindow "Calculator" [id=main actions=[raise]]\n    - [1] AXScrollArea [id=StandardResultView actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n      - AXStaticText = "10 + 21" (Last Expression)\n    - [2] AXScrollArea [id=StandardInputView;value:31 actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n      - AXStaticText = "31" (Edit field)\n    - [3] AXButton (Delete) [id=Delete help="Delete the last digit or operation entered (long press to delete all)" actions=[press]]\n    - [4] AXButton (All Clear) [id=AllClear actions=[press]]\n    - [5] AXButton (Percent) [id=Percent actions=[press]]\n    - [6] AXButton (Divide) [id=Divide actions=[press]]\n    - [7] AXButton (7) [id=Seven actions=[press]]\n    - [8] AXButton (8) [id=Eight actions=[press]]\n    - [9] AXButton (9) [id=Nine actions=[press]]\n    - [10] AXButton (Multiply) [id=Multiply actions=[press]]\n    - [11] AXButton (4) [id=Four actions=[press]]\n    - [12] AXButton (5) [id=Five actions=[press]]\n    - [13] AXButton (6) [id=Six actions=[press]]\n    - [14] AXButton (Subtract) [id=Subtract actions=[press]]\n    - [15] AXButton (1) [id=One actions=[press]]\n    - [16] AXButton (2) [id=Two actions=[press]]\n    - [17] AXButton (3) [id=Three actions=[press]]\n    - [18] AXButton (Add) [id=Add actions=[press]]\n    - [19] AXButton (Change Sign) [id=Negate help="Change sign of a value" actions=[press]]\n    - [20] AXButton (0) [id=Zero actions=[press]]\n    - [21] AXButton (Point) [id=Decimal actions=[press]]\n    - [22] AXButton (Equals) [id=Equals actions=[press]]\n  - [23] AXToolbar\n    - [24] AXButton (Show Sidebar) [help="Show Sidebar" actions=[increment,decrement,delete,cancel,press]]\n    - [25] AXButton (Mode) [id=Mode: basic; unitConversion: false help="Change Calculator mode" actions=[increment,decrement,delete,cancel,press] custom_actions=["Move previous","Remove from toolbar"]]\n  - [26] AXButton [actions=[press]]\n  - [27] AXButton [enabled=false actions=[press]]\n  - [28] AXButton [actions=[press]]\n- [29] AXMenuBar [actions=[cancel]] (menus collapsed: closed menus are not read; run an item with invoke_menu path, which lists a level\'s items when a segment is not found)\n  - [30] AXMenuBarItem "Apple" [actions=[cancel,press,pick]]\n  - [31] AXMenuBarItem "Calculator" [actions=[cancel,press,pick]]\n  - [32] AXMenuBarItem "Edit" [actions=[cancel,press,pick]]\n  - [33] AXMenuBarItem "View" [actions=[cancel,press,pick]]\n  - [34] AXMenuBarItem "Window" [actions=[cancel,press,pick]]\n  - [35] AXMenuBarItem "Help" [actions=[cancel,press,pick]]\n';

export const CALCULATOR_CLEARED = {
  steps: [{ tool: "click", args: { element_token: "s00000001:4" } }],
  reply: [
    'run_steps: 1/1 steps ok\n1. click ok: Sent, effect not verified: performed AXPress on element [4] AXButton "" in window 102987 of pid 64873, in the background.\nobservation: changed since s00000001: 1 added, 1 changed, 3 removed (below)',
    'window_id=102987 pid=64873 size=460x816 elements=35 walk_ms=9 snapshot_id=s00000002 ui_tree_revision=1798826006310081 capture_id=capture_3f1bbd22e9684dbbb726c6a57c158c06_0000000000000001\n\nsince s00000001: 1 added, 1 changed, 3 removed. Use element_tokens s00000002:N for + and ~ rows and unchanged rows; - ids are from s00000001.\n+ [1] AXScrollArea [id=StandardInputView;value:0 actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n~ AXStaticText = "0" (Edit field)\n- [1] AXScrollArea [id=StandardResultView actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n- [2] AXScrollArea [id=StandardInputView;value:31 actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n- AXStaticText = "31" (Edit field)\nreindexed: [3-35] -> [2-34]',
    "Invalidated snapshots s00000001: their element_tokens are stale.",
  ],
};

export const CALCULATOR_ADDED = {
  steps: [
    { tool: "click", args: { element_token: "s00000002:14" } },
    { tool: "click", args: { element_token: "s00000002:19" } },
    { tool: "click", args: { element_token: "s00000002:17" } },
    { tool: "click", args: { element_token: "s00000002:15" } },
    { tool: "click", args: { element_token: "s00000002:14" } },
    { tool: "click", args: { element_token: "s00000002:21" } },
  ],
  reply: [
    'run_steps: 6/6 steps ok\n1. click ok: Sent, effect not verified: performed AXPress on element [14] AXButton "" in window 102987 of pid 64873, in the background.\n2. click ok: Sent, effect not verified: performed AXPress on element [19] AXButton "" in window 102987 of pid 64873, in the background.\n3. click ok: Sent, effect not verified: performed AXPress on element [17] AXButton "" in window 102987 of pid 64873, in the background.\n4. click ok: Sent, effect not verified: performed AXPress on element [15] AXButton "" in window 102987 of pid 64873, in the background.\n5. click ok: Sent, effect not verified: performed AXPress on element [14] AXButton "" in window 102987 of pid 64873, in the background.\n6. click ok: Sent, effect not verified: performed AXPress on element [21] AXButton "" in window 102987 of pid 64873, in the background.\nobservation: changed since s00000002: 3 added, 1 changed, 1 removed (below)',
    'window_id=102987 pid=64873 size=460x816 elements=36 walk_ms=18 snapshot_id=s00000003 ui_tree_revision=1798826011712885 capture_id=capture_3f1bbd22e9684dbbb726c6a57c158c06_0000000000000002\n\nsince s00000002: 3 added, 1 changed, 1 removed. Use element_tokens s00000003:N for + and ~ rows and unchanged rows; - ids are from s00000002.\n+ [1] AXScrollArea [id=StandardResultView actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n+ [2] AXScrollArea [id=StandardInputView;value:31 actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\n+ AXStaticText = "31" (Edit field)\n~ AXStaticText = "10 + 21" (Last Expression)\n- [1] AXScrollArea [id=StandardInputView;value:0 actions=[scrollleftbypage,scrollrightbypage,scrollupbypage,scrolldownbypage] custom_actions=["Copy"]]\nreindexed: [2-34] -> [3-35]',
    "Invalidated snapshots s00000002: their element_tokens are stale.",
  ],
};

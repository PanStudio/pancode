## Open a project in your terminal

Start in a checkout. The `pancode` command stays in the terminal where you run it:

```sh
cd /path/to/your/project
pancode
```

Use `/tour` for the introduction. Press **Alt+1** through **Alt+5** for Chat, Agents, Tasks, Board and Views. While Panos works, **Enter** queues another message for the next pause. **Alt+S** interrupts to send it now.

## Work in two panes

Start PanCode from your app menu, Start Menu or `~/Applications/PanCode.app`. The installer includes the window on Linux x64 with glibc 2.28 or newer, WSL 2 x64, Macs with Apple silicon and Windows x64.

Press **Ctrl+Shift+B** for the sidebar. Open a project, then use **Alt+I** to split the pane. Keep the conversation in one pane and use **Alt+~** for a shell to check the diff. To restore tabs and sessions at startup, set `window.restoreOnLaunch: true` in your user settings.

::: capture panterm-home panterm-tabs-panes
:::

On Windows (including WSL using the Windows PanCode window), while the notification-area tray icon is active and a tab's session is still running, closing the window hides it to the tray instead of ending your session; choosing Quit PanCode from the tray ends the sessions. On Linux and macOS, closing the window ends its sessions.

## Open the same session on the web

Type `/web` in the conversation. If PanCode cannot open a browser, it prints the address. To start from the workspace list instead, run:

```sh
pancode gui --open
```

Open the workspace and choose a task. In the **Session** column, expand **Changes** to check the diff. Open **Artifacts** for the tool output. Type `/` in the composer for session commands.

::: capture gui-task
:::

Connection banners distinguish **Reconnecting** from **Not connected** while keeping the conversation and results you already loaded visible. **Reconnecting** means the event stream dropped and the app is retrying automatically. **Not connected** means authentication was rejected and retrying stopped; run `pancode gui` again or paste a fresh launch link.

## Review a request

With **Ask first**, Panos can edit workspace files. For a call that needs your decision, check the command and the folder on the approval card. Choose **Allow once** or **Reject**. In the terminal, **Enter** allows the call and **Esc** denies it without stopping the turn.

## Start the web workspace at login

On Linux or WSL 2 with a systemd user session, run:

```sh
pancode gui background install --open
```

For an optional Linux desktop entry, run `pancode gui launcher install`. The background service and launcher each have an `uninstall` command. The [desktop app guide](/docs/guide/gui.html) covers those options.

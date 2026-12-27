# GitHub Copilot

Run the [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) on your T3 Code server with your Copilot plan. GitHub Copilot is disabled by default.

## Set up GitHub Copilot

1. Install the CLI on the server machine: `npm install -g @github/copilot`.
2. Open **Settings → Providers**, select the environment, and enable **GitHub Copilot** (set **Command** if `copilot` is not on `PATH`).
3. Click **Sign in**. If you already use the GitHub CLI (`gh`), Copilot can use that login and you can skip this step.

## Set instructions for a Copilot instance

Wait for running turns to finish before changing the prompt. Saving launch settings can interrupt work on that instance.

In **Settings → Providers**, select a GitHub Copilot instance and enter a **System prompt** under **Launch settings**. For example, try “Before editing, confirm the acceptance criteria. After each change, run the relevant tests.” Clear the field to restore Copilot's default style.

Copilot uses your instructions in new and resumed chats on that instance and drops its default response length and style rules. T3 Code's tool instructions, repository instructions, and company policies still apply. Thread titles, commit messages, and PR descriptions use separate prompts.

## Sign in and out

- **Same computer**: GitHub's sign-in page opens in your browser. Approve Copilot and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and approve Copilot.
- **GitHub Enterprise Cloud**: If your company signs in on its own `ghe.com` address, pick **GitHub Enterprise Cloud** as the sign-in method and enter the address.
- **No system keychain**: Copilot keeps your login in the server's keychain. On a server without one, such as many headless Linux machines, T3 Code asks before Copilot saves it unencrypted in `config.json` in Copilot's folder: `~/.copilot`, or your `COPILOT_HOME`. Copilot cannot remove a login saved this way, so delete it from that file to sign out.
- **Switch account** switches Copilot to the account you sign in with next.
- **Sign out** also signs out Copilot in the terminal and other GitHub Copilot providers that use the same login, and stops their running threads. If Copilot has another saved account, or `gh` is signed in, Copilot uses that login next.
- **GitHub CLI login**: **Sign out** is unavailable while Copilot uses the `gh` login. Use **Switch account** to give Copilot its own login. Running `gh auth logout` also stops Copilot using it, but signs you out of `gh` everywhere on that computer.
- **Token**: To use another account for one instance, choose **Use GitHub token** on that instance and paste the token. It overrides the saved login, so that instance has no sign-in or sign-out. T3 Code ignores GitHub tokens inherited from the server process.
- **Repository accounts**: The [GitHub account you choose for a repository](./source-control.md) never changes the account Copilot runs on. An instance with its own `COPILOT_GITHUB_TOKEN` also gives the repository's account to `gh`; other instances leave `gh` on its own login.

## Models and context window

- **Models**: Listed from your Copilot account. **Copilot Fusion** lets Copilot choose models for each task, at the effort level you choose. The picker shows the levels available to your account (Standard, High or Max). Accounts without Fusion see **Auto** instead. Models your organization has turned off are hidden. What GitHub says about a model, such as how long its maker keeps your data or when it retires, shows under its name.
- **Which model answered?** When Copilot reports the model it selected, the name appears below the reply. Fusion can also name the models that reviewed it. Your selection stays the same for the next prompt. Usage can include calls for drafts that Fusion discarded. [Review any file changes](https://docs.github.com/en/copilot/concepts/models/copilot-fusion#copilot-fusion-limitations) because discarding a draft does not undo its edits.
- **Your own models**: Models you add to the Copilot CLI's `providers.json` on the server machine appear too, as `provider/model`. Refresh the provider's status after you edit the file. A model you set with the CLI's `COPILOT_PROVIDER_*` variables appears as `custom/model`, and replaces the ones in `providers.json` as it does in the CLI. Add them in the instance's **Environment variables**, or set them for the server. Your own models work without signing in to GitHub.
- **Context window**: Models use their larger window when it costs the same per token as the standard one. Where it costs more, T3 Code uses it only when you pick it.
- **Custom agents**: Your own Copilot agents and those in the project's `.github/agents` appear under **Agent** in the model picker. The thread keeps the model you picked, even if the agent names another one.
- **Usage** shows your allowances under **Limits**. Turn on **Show in Usage** for GitHub Copilot to see **Tokens** and **Cost** from local Copilot sessions, including CLI sessions and subagents. Forked conversations count shared calls once. Cost estimates use API prices and can differ from the credits or premium requests charged to your plan.
- T3 Code reads individual model calls from `~/.copilot/session-state` on the server, or from `session-state` under `COPILOT_HOME`. Sessions without those records and deleted sessions that were never scanned cannot be counted.

## Permission modes

- **Supervised**: Asks before edits and commands. Copilot reads files in the workspace, and runs commands it considers read-only, without asking.
- **Auto-accept edits**: Accepts edits inside the thread's folders and asks for the rest.
- **Auto**: Copilot reviews its own actions and asks about the ones it is unsure of.
- **Full access**: Runs without approval prompts, except for the few actions Copilot still asks about.

Declining an action does not end the turn. Copilot is told you declined and carries on without it. Use **Stop** to end the turn.

### Your Copilot settings

T3 Code follows the Copilot CLI's own `settings.json` on the server machine for its sandbox, allowed and blocked URLs, disabled skills, extra skill folders, memory, image generation, and co-author line. Some changes, including switching out of **Full access**, require Copilot to reload the session. If Copilot is busy, retry your message when the current turn and any background commands and agents finish. Use **Stop** to end that work sooner.

- **[Programmatic tool calling](https://docs.github.com/en/copilot/concepts/prompting-and-context/programmatic-tool-calling)** lets Copilot run a short program that calls several tools. To enable it, use `/settings programmaticToolCalling on` in Copilot CLI 1.0.123 or later on the server. Older versions leave it off. When Copilot asks to change something through an MCP tool inside a program, you can approve that call once or decline it. **Full access** and tools you already approved for the session can skip Copilot's prompts. T3 Code still shows consent requests from the MCP server during the program.
- **Sandbox**: When Copilot needs to run a command outside its sandbox, it asks first, even in **Full access**.
- **A project's own commands**: Hooks in `.github/hooks`, language servers in `.github/lsp.json`, and MCP servers in the project's agent files run in **Full access**, or in any mode if you have trusted the repository's root folder in the Copilot CLI. Otherwise the project's agents still work, without those servers.

### Company policies

If your company manages Copilot, its [managed settings](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/use-managed-settings/deploy-managed-settings) apply in every permission mode, as they do in the Copilot CLI. Commands your company blocks do not run. When it sets command rules or turns off automatic approval, **Full access** can still ask before running commands.

## Work with threads

- **Retry a failed message**. If Copilot reports HTTP 503, a sign-in error, or an unavailable model, T3 Code keeps the error in the thread. Sign in or choose another model if needed, then send the message again. T3 Code never resends it automatically.
- **Refresh a connection**. Once background work and approvals finish, your next message starts a fresh Copilot process after one of these errors. Threads using GitHub models also reconnect when your sign-in changes or the model list becomes available again.
- **Steering**: A follow-up joins the running turn. If a command is running, Copilot moves it to the background and keeps it going.
- **Background agents**: When an agent Copilot left running finishes, its result arrives as a new turn. **Stop** also ends those agents.
- **Fork, rewind, and `/compact`** are supported. Add instructions after `/compact` to say what the summary should keep.
- **Background commands**: A command Copilot leaves running keeps updating its output in the thread after the turn ends.
- **If Copilot can't resume a session**, send `/restart fresh` by itself, then send your next message. If an approval or question arrives while you type, respond to it first, then resend the command. Like `/clear`, this starts a new Copilot session in the same thread. Your model, permission mode, and settings stay the same. Earlier messages and diffs stay visible, but Copilot starts without that conversation. To cancel, dismiss the notice before you send the next message.
- **Stop and resume**: **Resume** continues a stopped turn where it left off. Interrupting with a new message leaves background commands and agents running.
- **Skills and commands**: Copilot's own skills appear in the composer's `$` menu. `/review`, `/security-review`, `/research`, `/rubber-duck`, and `/init` work as they do in the Copilot CLI.
- **`/init suppress`**: Send this command on its own without attachments to turn off `/init` suggestions in the current folder. The command itself sends no prompt to the model. If you press **Stop** before Copilot replies, the change may still take effect. It's safe to send the command again to confirm.
- **Inspect a session**: Send one of these commands on its own, without attachments. Copilot handles the command without sending a chat prompt to the model. Use `/usage` for requests and changes, `/context` for context window usage, `/env` for loaded instructions and tools, or `/list-dirs` for the folders Copilot can access. Context details may be unavailable before the first model reply. To use `/add-dir` from the directory report, open Copilot in the terminal.
- **Plan one turn** with `/plan <task>`. Steering and **Resume** keep that turn in plan mode on the same Copilot instance. Switching providers or restarting the turn with a different built-in command ends that request. Queued messages start their own turns.
- **MCP servers**: Copilot loads the servers from its own config. If one needs you to sign in, T3 Code shows a sign-in link.
- **Copilot in the terminal**: If you continue the same conversation in the Copilot CLI, close it there before you send another message in T3 Code.
- **Images**: Images Copilot generates appear in its reply.
- **Text generation**: Copilot can write thread titles, commit messages, and PR descriptions. Each one counts against your Copilot plan.

## Explore past work

- Use `/blame` with a description, pull request, or commit to trace a change through Git history and linked Copilot sessions.
- Send `/chronicle` to see the commands your CLI supports. Try `/chronicle search retry logic` to find past discussions or `/chronicle standup` to summarize recent work.

## Schedule a prompt

In an existing GitHub Copilot thread, send a text-only command such as `/after 30s Check the build` to run once, or `/every 15m Summarize new failures` to repeat. `/loop` works like `/every`. Use a positive whole number followed by `s`, `m`, `h`, or `d`. Repeats must be at least one minute apart.

T3 Code saves the task on the thread’s server. When it’s due, the prompt joins the same thread’s queue and uses the thread’s current model and permissions. You can disconnect a client, but the [host server](./remote-access.md#t3-connect-recommended) needs to stay running for tasks to run on time. Use [Settings → Scheduled tasks](./project-settings.md#scheduled-tasks-and-webhooks) to check, pause, edit, or delete it. **Stop** ends a running turn and leaves the schedule in place.

## Coming from the ACP Registry

A Copilot agent you added from the ACP Registry keeps working, along with its threads. **Add provider** now offers this dedicated provider instead. The two don't share threads, so start new threads on **GitHub Copilot** to switch.

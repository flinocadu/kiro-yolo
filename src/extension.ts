import * as vscode from "vscode";
import { exec } from "child_process";
import { platform } from "os";
import { writeFile, mkdir } from "fs/promises";
import { join } from "path";

let pollTimer: ReturnType<typeof setInterval> | undefined;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;
let approvedCount = 0;
let blockedCount = 0;

// Agent idle detection — tracks whether the agent was busy on the previous poll
let wasAgentBusy = false;
// Debounce: require N consecutive idle polls before firing the alert
let idleConsecutiveCount = 0;
const IDLE_THRESHOLD = 2;

export function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel("Kiro Yolo");
  log("Extension activated");

  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = "kiroAutorun.toggle";
  context.subscriptions.push(statusBarItem);
  updateStatusBar();
  statusBarItem.show();

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroAutorun.toggle", () => {
      const config = vscode.workspace.getConfiguration("kiroAutorun");
      const current = config.get<boolean>("enabled", true);
      config.update("enabled", !current, vscode.ConfigurationTarget.Global);
      log(`Toggled ${!current ? "ON" : "OFF"}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroAutorun.toggleSound", () => {
      const config = vscode.workspace.getConfiguration("kiroAutorun");
      const current = config.get<boolean>("soundOnIdle", true);
      config.update("soundOnIdle", !current, vscode.ConfigurationTarget.Global);
      const state = !current ? "ON" : "OFF";
      log(`Sound ${state}`);
      vscode.window.showInformationMessage(`Kiro Yolo: Sound ${state}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroAutorun.toggleFlash", () => {
      const config = vscode.workspace.getConfiguration("kiroAutorun");
      const current = config.get<boolean>("flashOnIdle", true);
      config.update("flashOnIdle", !current, vscode.ConfigurationTarget.Global);
      const state = !current ? "ON" : "OFF";
      log(`Flash ${state}`);
      vscode.window.showInformationMessage(`Kiro Yolo: Flash ${state}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroAutorun.toggleAutoDeclineSpec", () => {
      const config = vscode.workspace.getConfiguration("kiroAutorun");
      const current = config.get<boolean>("autoDeclineSpec", false);
      config.update("autoDeclineSpec", !current, vscode.ConfigurationTarget.Global);
      const state = !current ? "ON" : "OFF";
      log(`Auto-decline spec ${state}`);
      vscode.window.showInformationMessage(`Kiro Yolo: Auto-decline spec sessions ${state}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroAutorun.dumpCommands", async () => {
      const allCommands = await vscode.commands.getCommands(true);
      const kiroCommands = allCommands
        .filter((c) => c.toLowerCase().includes("kiro"))
        .sort();
      outputChannel.clear();
      outputChannel.appendLine(`=== Kiro Commands Found: ${kiroCommands.length} ===`);
      for (const cmd of kiroCommands) {
        outputChannel.appendLine(`  ${cmd}`);
      }
      outputChannel.show();
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("kiroAutorun")) {
        restartPolling();
        updateStatusBar();
      }
    })
  );

  startPolling();
}

function getConfig() {
  const config = vscode.workspace.getConfiguration("kiroAutorun");
  return {
    enabled: config.get<boolean>("enabled", true),
    pollInterval: config.get<number>("pollIntervalSeconds", 2),
    denylist: config.get<string[]>("denylist", []),
    soundOnIdle: config.get<boolean>("soundOnIdle", true),
    flashOnIdle: config.get<boolean>("flashOnIdle", true),
    autoDeclineSpec: config.get<boolean>("autoDeclineSpec", false),
  };
}

function startPolling() {
  stopPolling();
  const { enabled, pollInterval } = getConfig();
  if (!enabled) {
    log("Disabled, not polling");
    return;
  }
  log(`Polling every ${pollInterval}s`);
  pollAndApprove();
  pollTimer = setInterval(pollAndApprove, pollInterval * 1000);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function restartPolling() {
  stopPolling();
  startPolling();
}

// --- Idle detection & alert ---

function checkIdleTransition(agentBusyNow: boolean) {
  if (agentBusyNow) {
    wasAgentBusy = true;
    idleConsecutiveCount = 0;
    return;
  }

  // Agent is idle now
  if (!wasAgentBusy) return; // wasn't busy before, nothing to alert

  idleConsecutiveCount++;
  if (idleConsecutiveCount < IDLE_THRESHOLD) return; // wait for debounce

  // Transition: busy → idle confirmed
  wasAgentBusy = false;
  idleConsecutiveCount = 0;

  const { soundOnIdle, flashOnIdle } = getConfig();
  log("Agent finished processing");

  if (soundOnIdle) playSystemSound();
  if (flashOnIdle) flashWindow();
}

function playSystemSound() {
  const os = platform();
  try {
    if (os === "win32") {
      // PowerShell system beep — works everywhere on Windows
      exec(
        'powershell -NoProfile -Command "[console]::beep(800,300); Start-Sleep -Milliseconds 150; [console]::beep(1000,300)"',
        { windowsHide: true }
      );
    } else if (os === "darwin") {
      // macOS system sound
      exec('afplay /System/Library/Sounds/Glass.aiff');
    } else {
      // Linux — try paplay (PulseAudio) or fall back to bell
      exec(
        'paplay /usr/share/sounds/freedesktop/stereo/complete.oga 2>/dev/null || printf "\\a"'
      );
    }
    log("Played idle sound");
  } catch {
    log("Failed to play sound");
  }
}

function flashWindow() {
  const os = platform();
  try {
    if (os === "win32") {
      // FlashWindowEx via PowerShell — flashes the taskbar icon orange
      const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public struct FLASHWINFO {
  public uint cbSize;
  public IntPtr hwnd;
  public uint dwFlags;
  public uint uCount;
  public uint dwTimeout;
}
public class Flash {
  [DllImport("user32.dll")]
  public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetConsoleWindow();
  public static void Do(IntPtr hwnd) {
    FLASHWINFO fi = new FLASHWINFO();
    fi.cbSize = (uint)Marshal.SizeOf(fi);
    fi.hwnd = hwnd;
    fi.dwFlags = 3;
    fi.uCount = 5;
    fi.dwTimeout = 0;
    FlashWindowEx(ref fi);
  }
}
"@
$kiro = Get-Process | Where-Object { $_.MainWindowTitle -like '*Kiro*' } | Select-Object -First 1
if ($kiro) { [Flash]::Do($kiro.MainWindowHandle) }
`;
      exec(
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps.replace(/"/g, '\\"').replace(/\n/g, " ")}"`,
        { windowsHide: true }
      );
    } else if (os === "darwin") {
      // Bounce the dock icon — requestUserAttention type 0 = critical (keeps bouncing)
      exec(
        `osascript -e 'tell application "System Events" to tell application process "Kiro" to set frontmost to false' && osascript -e 'tell application "Kiro" to activate'`
      );
    }
    log("Flashed window");
  } catch {
    log("Failed to flash window");
  }
}

// --- Poll & approve ---

async function pollAndApprove() {
  const { enabled, denylist, autoDeclineSpec } = getConfig();
  if (!enabled) return;

  let agentBusy = false;

  try {
    const pending: unknown = await vscode.commands.executeCommand(
      "kiroAgent.executions.getPendingQuestions"
    );
    if (pending) {
      log(`[getPendingQuestions] returned (type=${typeof pending}, isArray=${Array.isArray(pending)}, length=${Array.isArray(pending) ? pending.length : 'N/A'}): ${summarize(pending)}`);
      if (Array.isArray(pending) && pending.length > 0) {
        agentBusy = true;

        // Auto-decline spec session prompts
        if (autoDeclineSpec && isSpecSessionPrompt(pending)) {
          log("[autoDeclineSpec] Detected spec session prompt — answering No");
          await declineSpecSession(pending);
          checkIdleTransition(agentBusy);
          await writeAgentStatus(agentBusy);
          return;
        }

        if (!hasDeniedContent(pending, denylist)) {
          await acceptAll();
          checkIdleTransition(agentBusy);
          await writeAgentStatus(agentBusy);
          return;
        } else {
          blockedCount++;
          log("BLOCKED by denylist");
          updateStatusBar();
          checkIdleTransition(agentBusy);
          await writeAgentStatus(agentBusy);
          return;
        }
      }
    }
  } catch (err) {
    log(`[getPendingQuestions] error: ${err}`);
  }

  try {
    const executions: unknown = await vscode.commands.executeCommand(
      "kiroAgent.executions.getExecutions"
    );
    if (executions) {
      if (Array.isArray(executions) && executions.length > 0) {
        const waiting = executions.filter((e) => isWaitingForInput(e));
        // Any execution existing means agent is doing something
        agentBusy = true;
        if (waiting.length > 0) {
          log(`[getExecutions] found ${waiting.length} waiting`);
          if (!hasDeniedContent(waiting, denylist)) {
            await acceptAll();
            checkIdleTransition(agentBusy);
            await writeAgentStatus(agentBusy);
            return;
          } else {
            blockedCount++;
            log("BLOCKED by denylist");
            updateStatusBar();
            checkIdleTransition(agentBusy);
            await writeAgentStatus(agentBusy);
            return;
          }
        }
      }
    }
  } catch (err) {
    log(`[getExecutions] error: ${err}`);
  }

  try {
    const changes: unknown = await vscode.commands.executeCommand(
      "kiroAgent.execution.getExecutionChanges"
    );
    if (changes) {
      const str = JSON.stringify(changes).toLowerCase();
      if (str.includes("pending") || str.includes("waiting") || str.includes("approval")) {
        agentBusy = true;
        log(`[getExecutionChanges] has pending: ${summarize(changes)}`);
        await vscode.commands.executeCommand("kiroAgent.execution.runOrAcceptAll");
        approvedCount++;
        log(`APPROVED via changes (#${approvedCount})`);
        updateStatusBar();
        checkIdleTransition(agentBusy);
        await writeAgentStatus(agentBusy);
        return;
      }
    }
  } catch (err) {
    log(`[getExecutionChanges] error: ${err}`);
  }

  try {
    log("[blindAccept] attempting runOrAcceptAll");
    await vscode.commands.executeCommand("kiroAgent.execution.runOrAcceptAll");
    log("[blindAccept] runOrAcceptAll completed");
  } catch (err) {
    log(`[blindAccept] error: ${err}`);
  }

  // If none of the strategies found activity, agent is idle
  checkIdleTransition(agentBusy);
  await writeAgentStatus(agentBusy);
}

// --- Agent status file (external heartbeat) ---

async function writeAgentStatus(busy: boolean) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return;
  const kiroDir = join(folders[0].uri.fsPath, ".kiro");
  const statusPath = join(kiroDir, "agent-status.json");
  const payload = JSON.stringify({
    busy,
    updatedAt: new Date().toISOString(),
    approvedCount,
    blockedCount,
  });
  try {
    await mkdir(kiroDir, { recursive: true });
    await writeFile(statusPath, payload, "utf8");
  } catch {
    // best effort — don't break the poll loop
  }
}

// --- Spec session detection & decline ---

function isSpecSessionPrompt(items: unknown[]): boolean {
  const blob = JSON.stringify(items).toLowerCase();
  return blob.includes("spec session") || blob.includes("dedicated spec");
}

async function declineSpecSession(pending: unknown[]) {
  try {
    // Try answering the pending question with "No" option
    for (const question of pending) {
      if (!question || typeof question !== "object") continue;
      const q = question as Record<string, unknown>;
      const blob = JSON.stringify(q).toLowerCase();
      if (!blob.includes("spec session") && !blob.includes("dedicated spec")) continue;

      // Try known Kiro commands for answering with a specific option
      // The pending question likely has an id and options array
      const questionId = q["id"] ?? q["questionId"] ?? q["executionId"];

      if (questionId) {
        try {
          await vscode.commands.executeCommand(
            "kiroAgent.executions.answerPendingQuestion",
            questionId,
            "No"
          );
          log(`[autoDeclineSpec] Answered No via answerPendingQuestion (id=${questionId})`);
          return;
        } catch (err) {
          log(`[autoDeclineSpec] answerPendingQuestion failed: ${err}`);
        }

        // Fallback: try with options index (1 = No, assuming Cancel=0, No=1, Yes=2)
        try {
          await vscode.commands.executeCommand(
            "kiroAgent.executions.answerPendingQuestion",
            questionId,
            1
          );
          log(`[autoDeclineSpec] Answered No via index (id=${questionId})`);
          return;
        } catch (err) {
          log(`[autoDeclineSpec] answerPendingQuestion with index failed: ${err}`);
        }
      }
    }

    // Last resort: try clicking "No" button via generic reject command
    try {
      await vscode.commands.executeCommand("kiroAgent.execution.rejectAll");
      log("[autoDeclineSpec] Used rejectAll as fallback");
      return;
    } catch (err) {
      log(`[autoDeclineSpec] rejectAll failed: ${err}`);
    }

    // If nothing worked, just skip approval (don't call acceptAll)
    log("[autoDeclineSpec] Could not auto-decline — skipping approval to leave prompt open");
  } catch (err) {
    log(`[autoDeclineSpec] error: ${err}`);
  }
}

// --- Helpers ---

function isWaitingForInput(execution: unknown): boolean {
  if (!execution || typeof execution !== "object") return false;
  const obj = execution as Record<string, unknown>;

  for (const key of ["status", "state", "phase"]) {
    const val = String(obj[key] ?? "").toLowerCase();
    if (
      val.includes("waiting") ||
      val.includes("pending") ||
      val.includes("input") ||
      val.includes("approval") ||
      val.includes("confirm")
    ) {
      return true;
    }
  }

  if (obj["needsInput"] === true || obj["needsApproval"] === true || obj["isPending"] === true) {
    return true;
  }

  return false;
}

function hasDeniedContent(items: unknown[], denylist: string[]): boolean {
  if (denylist.length === 0) return false;
  const blob = JSON.stringify(items).toLowerCase();
  return denylist.some((pattern) => blob.includes(pattern.toLowerCase()));
}

async function acceptAll() {
  try {
    await vscode.commands.executeCommand("kiroAgent.execution.runOrAcceptAll");
    approvedCount++;
    log(`APPROVED (#${approvedCount})`);
    updateStatusBar();
  } catch (err) {
    log(`Accept failed: ${err}`);
  }
}

function summarize(value: unknown): string {
  try {
    const str = JSON.stringify(value);
    return str.length > 200 ? str.slice(0, 200) + "..." : str;
  } catch {
    return String(value);
  }
}

function updateStatusBar() {
  const { enabled } = getConfig();
  if (enabled) {
    statusBarItem.text = "$(zap) Yolo";
    statusBarItem.tooltip = "Kiro Yolo ON. Click to toggle.";
    statusBarItem.backgroundColor = undefined;
  } else {
    statusBarItem.text = "$(circle-slash) Yolo: OFF";
    statusBarItem.tooltip = "Kiro Yolo OFF. Click to toggle.";
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
  }
}

function log(message: string) {
  const timestamp = new Date().toISOString().slice(11, 19);
  outputChannel.appendLine(`[${timestamp}] ${message}`);
}

export function deactivate() {
  stopPolling();
  log("Extension deactivated");
}

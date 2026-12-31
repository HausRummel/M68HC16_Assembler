// "M68HC16: Create Build Task": writes a tasks.json entry that assembles the
// top-level file. The entry is inserted in place, so paths are escaped correctly
// and existing tasks and comments stay as they are.

import * as fs from "fs";
import { applyEdits, modify, parse, ParseError, ParseErrorCode } from "jsonc-parser";
import * as path from "path";
import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/node";

const LABEL = "Assemble";
const OUTPUT_DIR = "build";

interface TaskEntry {
  label?: string;
  group?: string | { kind?: string; isDefault?: boolean };
}

/** `PATH`, else beside `m68hc16.serverPath`, else ask. */
async function assemblerCommand(): Promise<string | undefined> {
  const exe = process.platform === "win32" ? "m68hc16-asm.exe" : "m68hc16-asm";
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => d);
  if (dirs.some((d) => fs.existsSync(path.join(d, exe)))) {
    return "m68hc16-asm";
  }
  const server = vscode.workspace.getConfiguration("m68hc16").get<string>("serverPath", "").trim();
  if (path.isAbsolute(server)) {
    const sibling = path.join(path.dirname(server), exe);
    if (fs.existsSync(sibling)) {
      return sibling;
    }
  }
  const picked = await vscode.window.showOpenDialog({
    title: `${exe} is not on your PATH: where is it?`,
    openLabel: "Use This Assembler",
    filters: process.platform === "win32" ? { Programs: ["exe"] } : undefined,
  });
  return picked?.[0].fsPath;
}

/** Workspace-relative path with `/`, or undefined if `file` is outside `folder`. */
function relativeTo(folder: vscode.WorkspaceFolder, file: string): string | undefined {
  const rel = path.relative(folder.uri.fsPath, file);
  return rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".." ? rel.split(path.sep).join("/") : undefined;
}

/** Top-level files in `folder`: the server's list, or every source without one. */
async function sources(folder: vscode.WorkspaceFolder, client: LanguageClient | undefined): Promise<string[]> {
  let files: string[] = [];
  try {
    files = (await client?.sendRequest<string[]>("m68hc16/roots")) ?? [];
  } catch {
    // A server older than this request: fall through.
  }
  if (files.length === 0) {
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*.[aA][sS][mM]"));
    files = found.map((u) => u.fsPath).sort();
  }
  return files.map((f) => relativeTo(folder, f)).filter((f): f is string => f !== undefined);
}

export async function createBuildTask(client: LanguageClient | undefined): Promise<void> {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showErrorMessage("M68HC16: open the folder that holds your sources first.");
    return;
  }

  const tasksFile = vscode.Uri.joinPath(folder.uri, ".vscode", "tasks.json");
  let doc: vscode.TextDocument | undefined;
  try {
    await vscode.workspace.fs.stat(tasksFile);
    doc = await vscode.workspace.openTextDocument(tasksFile);
  } catch {
    // No tasks.json yet.
  }
  const errors: ParseError[] = [];
  const root = doc?.getText().trim() ? parse(doc.getText(), errors, { allowTrailingComma: true }) : {};
  if (errors.length > 0 || typeof root !== "object" || root === null || !Array.isArray(root.tasks ?? [])) {
    const escape = errors.some((e) => e.error === ParseErrorCode.InvalidEscapeCharacter);
    void vscode.window.showErrorMessage(
      escape
        ? 'M68HC16: tasks.json has a single "\\" in a string. Write Windows paths with "/" or "\\\\", then run this again.'
        : "M68HC16: tasks.json has errors. Fix them, then run this again.",
    );
    await vscode.window.showTextDocument(tasksFile);
    return;
  }
  const existing: TaskEntry[] = root.tasks ?? [];
  if (existing.some((t) => t?.label === LABEL)) {
    void vscode.window.showInformationMessage(`M68HC16: tasks.json already has a task named "${LABEL}".`);
    await vscode.window.showTextDocument(tasksFile);
    return;
  }

  const files = await sources(folder, client);
  if (files.length === 0) {
    void vscode.window.showErrorMessage("M68HC16: no .asm files in this folder.");
    return;
  }
  const source =
    files.length === 1
      ? files[0]
      : await vscode.window.showQuickPick(files, { placeHolder: "Top-level file to assemble (the one that INCLUDEs the rest)" });
  const command = source && (await assemblerCommand());
  if (!command) {
    return;
  }

  const hasDefault = existing.some((t) => typeof t?.group === "object" && t.group?.kind === "build" && t.group.isDefault);
  const task = {
    label: LABEL,
    type: "process",
    command,
    args: [source, "--bin", "-o", OUTPUT_DIR],
    options: { cwd: "${workspaceFolder}" },
    problemMatcher: "$m68hc16",
    group: hasDefault ? "build" : { kind: "build", isDefault: true },
  };
  try {
    const eol = doc?.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const formattingOptions = { insertSpaces: true, tabSize: 2, eol };
    let text = doc?.getText().trim() ? doc.getText() : "{}";
    if (root.version === undefined) {
      text = applyEdits(text, modify(text, ["version"], "2.0.0", { formattingOptions }));
    }
    text = root.tasks
      ? applyEdits(text, modify(text, ["tasks", existing.length], task, { formattingOptions, isArrayInsertion: true }))
      : applyEdits(text, modify(text, ["tasks"], [task], { formattingOptions }));
    if (doc) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(tasksFile, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
      if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
        throw new Error("tasks.json could not be saved");
      }
    } else {
      await vscode.workspace.fs.writeFile(tasksFile, Buffer.from(text + "\n", "utf8"));
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, OUTPUT_DIR));
  } catch (err) {
    void vscode.window.showErrorMessage(`M68HC16: could not write the build task (${err}).`);
    return;
  }
  await vscode.window.showTextDocument(tasksFile);
}

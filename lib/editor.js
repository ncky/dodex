import path from "path";
import { execa } from "execa";
import { repoRoot } from "./constants.js";

export async function openDockerfileInEditor() {
  const editor = process.env.EDITOR || process.env.VISUAL || "nano";
  const filePath = path.join(repoRoot, "Dockerfile");
  const proc = execa(editor, [filePath], { stdio: "inherit" });
  await proc;
}

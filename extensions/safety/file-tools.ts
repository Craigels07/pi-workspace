// Pi's read, write and edit, opening only the place that was checked. A command that runs at the same
// time could swap a folder for a link after the check, and lead Pi out of the project.
import { constants, mkdirSync, readlinkSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const { O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_RDWR, O_TRUNC, O_WRONLY } = constants;

// The kernel's own name for an open file or folder. It stays the same one, whatever is moved.
const held = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

// `path` is a real path, so a link anywhere in it means that something was swapped.
async function openFolder(path: string, create: boolean): Promise<FileHandle> {
  let folder: FileHandle;
  try {
    folder = await open(path, O_RDONLY | O_DIRECTORY);
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = await openFolder(dirname(path), create);
    try {
      mkdirSync(`${held(parent)}/${basename(path)}`, { recursive: true });
    } finally {
      await parent.close();
    }
    folder = await open(path, O_RDONLY | O_DIRECTORY);
  }
  if (readlinkSync(held(folder)) === path) return folder;
  await folder.close();
  throw new Error(`access denied: ${path} changed after it was checked`);
}

async function withFile<T>(path: string, flags: number, use: (file: FileHandle) => Promise<T>): Promise<T> {
  const folder = await openFolder(dirname(path), (flags & O_CREAT) !== 0);
  try {
    const file = await open(`${held(folder)}/${basename(path)}`, flags | O_NOFOLLOW).catch((error) => {
      error.message = error.message.replace(held(folder), dirname(path)); // name the file as Pi would
      throw error;
    });
    try {
      return await use(file);
    } finally {
      await file.close();
    }
  } finally {
    await folder.close();
  }
}

const writeFile = (path: string, content: string) =>
  withFile(path, O_WRONLY | O_CREAT | O_TRUNC, (file) => file.writeFile(content));

// Leaves a tool alone that another extension has replaced. The checks in index.ts cover that one too.
export function registerFileTools(pi: ExtensionAPI) {
  const cwd = process.cwd(); // each call brings its own
  const builtIn = (name: string) => pi.getAllTools().some((tool) => tool.name === name && tool.sourceInfo.source === "builtin");
  if (builtIn("write")) {
    pi.registerTool(createWriteToolDefinition(cwd, { operations: { writeFile, mkdir: async () => {} } }));
  }
  if (builtIn("edit")) {
    const readFile = (path: string) => withFile(path, O_RDONLY, (file) => file.readFile());
    const access = (path: string) => withFile(path, O_RDWR, async () => {});
    pi.registerTool(createEditToolDefinition(cwd, { operations: { writeFile, readFile, access } }));
  }
  if (!builtIn("read")) return;
  const read = createReadToolDefinition(cwd);
  pi.registerTool({
    ...read,
    execute: (id, input, signal, onUpdate, ctx) =>
      withFile(input.path, O_RDONLY, async (file) => {
        const result = await read.execute(id, { ...input, path: held(file) }, signal, onUpdate, ctx);
        // For an image, Pi's answer names the file.
        const image = result.structuredContent as { note?: string } | undefined;
        if (image?.note) {
          const note = image.note.replace(held(file), input.path);
          for (const part of result.content) if (part.type === "text" && part.text === image.note) part.text = note;
          image.note = note;
        }
        return result;
      }),
  });
}

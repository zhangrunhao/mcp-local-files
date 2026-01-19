import fs from "node:fs/promises";
import path from "node:path";

export type ListEntry = {
  path: string; // relative
  type: "file" | "dir";
  size?: number;
  mtimeMs?: number;
};

const DEFAULT_DENY_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".turbo",
  ".idea",
  ".vscode"
]);

const DEFAULT_DENY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".zip", ".7z", ".rar", ".tar", ".gz",
  ".pdf",
  ".mp4", ".mov", ".mkv", ".avi",
  ".mp3", ".wav", ".flac"
]);

function isSubPath(root: string, p: string) {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function resolveSafe(rootAbs: string, userRelPath: string) {
  const cleaned = userRelPath.replace(/^\/+/, ""); // no leading /
  const abs = path.resolve(rootAbs, cleaned);
  if (!isSubPath(rootAbs, abs) && abs !== rootAbs) {
    throw new Error("Path escapes root");
  }
  return abs;
}

export async function listTree(opts: {
  rootAbs: string;
  subdir?: string;
  maxEntries: number;
  includeHidden: boolean;
}) {
  const startAbs = opts.subdir ? resolveSafe(opts.rootAbs, opts.subdir) : opts.rootAbs;
  const out: ListEntry[] = [];

  async function walk(dirAbs: string) {
    if (out.length >= opts.maxEntries) return;

    const base = path.basename(dirAbs);
    if (DEFAULT_DENY_DIRS.has(base)) return;
    if (!opts.includeHidden && base.startsWith(".") && dirAbs !== startAbs) return;

    let items: any[];
    try {
      items = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of items) {
      if (out.length >= opts.maxEntries) return;

      if (!opts.includeHidden && ent.name.startsWith(".")) continue;
      if (DEFAULT_DENY_DIRS.has(ent.name)) continue;

      const abs = path.join(dirAbs, ent.name);
      const rel = path.relative(opts.rootAbs, abs);

      if (ent.isDirectory()) {
        out.push({ path: rel, type: "dir" });
        await walk(abs);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (DEFAULT_DENY_EXT.has(ext)) continue;

        try {
          const st = await fs.stat(abs);
          out.push({ path: rel, type: "file", size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  }

  await walk(startAbs);
  return out;
}

export async function readTextFile(opts: {
  rootAbs: string;
  relPath: string;
  maxBytes: number;
  startLine?: number;
  endLine?: number;
}) {
  const abs = resolveSafe(opts.rootAbs, opts.relPath);
  const st = await fs.stat(abs);
  if (!st.isFile()) throw new Error("Not a file");
  if (st.size > opts.maxBytes * 10) {
    // 文件太大，避免直接读爆内存；仍允许读前 maxBytes
  }

  const buf = await fs.readFile(abs);
  // 简单二进制探测：含 0x00 直接当二进制拒绝
  if (buf.includes(0)) throw new Error("Binary file not supported");

  let text = buf.toString("utf8");
  let truncated = false;

  if (Buffer.byteLength(text, "utf8") > opts.maxBytes) {
    // 截断到 maxBytes（按字节粗略截断）
    text = Buffer.from(text, "utf8").subarray(0, opts.maxBytes).toString("utf8");
    truncated = true;
  }

  if (opts.startLine != null || opts.endLine != null) {
    const lines = text.split(/\r?\n/);
    const s = Math.max(1, opts.startLine ?? 1);
    const e = Math.min(lines.length, opts.endLine ?? lines.length);
    text = lines.slice(s - 1, e).join("\n");
  }

  return { text, truncated, size: st.size };
}

export async function searchInFiles(opts: {
  rootAbs: string;
  query: string;
  maxResults: number;
  maxBytesPerFile: number;
}) {
  const entries = await listTree({
    rootAbs: opts.rootAbs,
    maxEntries: 5000,
    includeHidden: false
  });

  const results: Array<{ path: string; line: number; preview: string }> = [];
  const q = opts.query;

  for (const ent of entries) {
    if (results.length >= opts.maxResults) break;
    if (ent.type !== "file") continue;

    try {
      const { text } = await readTextFile({
        rootAbs: opts.rootAbs,
        relPath: ent.path,
        maxBytes: opts.maxBytesPerFile
      });

      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (results.length >= opts.maxResults) break;
        if (lines[i].includes(q)) {
          results.push({
            path: ent.path,
            line: i + 1,
            preview: lines[i].slice(0, 200)
          });
        }
      }
    } catch {
      // ignore unreadable/binary
    }
  }

  return results;
}
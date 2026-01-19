import { createServer } from "node:http";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { listTree, readTextFile, searchInFiles } from "./fs-tools.js";

const PORT = Number(process.env.PORT ?? 3333);
const PROJECT_ROOT = process.env.PROJECT_ROOT;

if (!PROJECT_ROOT) {
  console.error("Missing env: PROJECT_ROOT=/absolute/path/to/your/project");
  process.exit(1);
}

const MAX_ENTRIES = Number(process.env.MAX_ENTRIES ?? 2000);
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES ?? 200_000); // 单文件最多返回 200KB 文本
const MAX_SEARCH_RESULTS = Number(process.env.MAX_SEARCH_RESULTS ?? 50);

const transport = new StreamableHTTPServerTransport({
  // sessionIdGenerator: undefined  // 保持默认即可；你也可以显式设为 undefined
});

const mcp = new McpServer({
  name: "local-files",
  version: "0.1.0"
});

/**
 * 工具 1：列出项目目录树（默认会忽略 .git/node_modules/dist/.next 等）
 */
mcp.tool(
  "fs_list",
  "List files under the project root (recursive). Returns relative paths and basic stats. Skips common large dirs.",
  {
    subdir: z.string().optional(),
    maxEntries: z.number().int().min(1).max(20000).optional(),
    includeHidden: z.boolean().optional()
  },
  async ({ subdir, maxEntries, includeHidden }) => {
    const items = await listTree({
      rootAbs: PROJECT_ROOT,
      subdir,
      maxEntries: maxEntries ?? MAX_ENTRIES,
      includeHidden: includeHidden ?? false
    });

    return {
      structuredContent: { root: PROJECT_ROOT, items },
      content: [{ type: "text", text: `Found ${items.length} entries.` }]
    };
  }
);

/**
 * 工具 2：读取文件（可选按行范围；会做简单二进制拒绝与大小截断）
 */
mcp.tool(
  "fs_read",
  "Read a UTF-8 text file under the project root. Supports optional line range. Large files will be truncated.",
  {
    path: z.string(),
    maxBytes: z.number().int().min(1000).max(2_000_000).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional()
  },
  async ({ path, maxBytes, startLine, endLine }) => {
    const { text, truncated, size } = await readTextFile({
      rootAbs: PROJECT_ROOT,
      relPath: path,
      maxBytes: maxBytes ?? MAX_FILE_BYTES,
      startLine,
      endLine
    });

    return {
      structuredContent: { path, size, truncated, text },
      content: [{ type: "text", text: truncated ? "Returned truncated content." : "Returned full content." }]
    };
  }
);

/**
 * 工具 3：简单全文搜索（逐文件扫描，适合小中型仓库；大仓库建议换 ripgrep）
 */
mcp.tool(
  "fs_search",
  "Search for a substring in text files under the project root. Returns up to maxResults matches.",
  {
    query: z.string().min(1),
    maxResults: z.number().int().min(1).max(200).optional()
  },
  async ({ query, maxResults }) => {
    const results = await searchInFiles({
      rootAbs: PROJECT_ROOT,
      query,
      maxResults: maxResults ?? MAX_SEARCH_RESULTS,
      maxBytesPerFile: 120_000
    });

    return {
      structuredContent: { query, results },
      content: [{ type: "text", text: `Found ${results.length} matches.` }]
    };
  }
);

await mcp.connect(transport);

createServer((req, res) => {
  if (req.method === "POST" && req.url === "/mcp") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const json = JSON.parse(body);
        await transport.handleRequest(req, res, json);
      } catch (err) {
        console.error("MCP error:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null
          })
        );
      }
    });
    return;
  }

  if (req.method === "GET" && req.url === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        name: "local-files",
        version: "0.1.0"
      })
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
}).listen(PORT, () => {
  console.log(`MCP listening: http://localhost:${PORT}/mcp`);
  console.log(`PROJECT_ROOT=${PROJECT_ROOT}`);
});

process.on("SIGINT", async () => {
  console.log("Shutting down...");
  try {
    await transport.close();
    await mcp.close();
  } catch (e) {
    console.error("Shutdown error:", e);
  }
  process.exit(0);
});

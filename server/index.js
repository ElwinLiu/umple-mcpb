#!/usr/bin/env node

/**
 * Umple MCP Server — zero-install UML diagram generator.
 *
 * Uses the Umple Online API for compilation.
 * Pure JavaScript — no native dependencies, works inside Claude Desktop's
 * built-in Node.js without any system-level installs.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const UMPLE_ONLINE_URL =
  "https://cruise.umple.org/umpleonline/scripts/compiler.php";
const REQUEST_TIMEOUT_MS = 60_000;

const DIAGRAM_TYPE_MAP = {
  GvClassDiagram: "classDiagram",
  GvStateDiagram: "stateDiagram",
  GvClassTraitDiagram: "traitDiagram",
  GvEntityRelationshipDiagram: "entityRelationshipDiagram",
};

// ---------------------------------------------------------------------------
// Umple Online API
// ---------------------------------------------------------------------------

async function compileUmpleOnline(umpleCode, diagramType) {
  const apiLanguage = DIAGRAM_TYPE_MAP[diagramType];
  if (!apiLanguage) {
    throw new Error(
      `Unknown diagram type: ${diagramType}. Supported: ${Object.keys(DIAGRAM_TYPE_MAP).join(", ")}`
    );
  }

  const body = new URLSearchParams({
    language: apiLanguage,
    languageStyle: "diagramUpdate",
    error: "true",
    umpleCode,
    filename: "model.ump",
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(UMPLE_ONLINE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(
      `Failed to reach Umple Online API: ${err.message}. Check your internet connection.`
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`Umple Online API returned HTTP ${response.status}`);
  }

  const html = await response.text();

  // Parse warnings/errors
  let warnings = "";
  let content = html;
  const splitIdx = html.indexOf("<p>URL_SPLIT");
  if (splitIdx !== -1) {
    const errPart = html.substring(0, splitIdx);
    content = html.substring(splitIdx + "<p>URL_SPLIT".length);
    const plain = errPart.replace(/<[^>]+>/g, " ").trim();
    if (plain.length > 0) warnings = plain;
  }

  if (!content.includes("<svg")) {
    const errorText = content.replace(/<[^>]+>/g, " ").trim();
    throw new Error(`Umple compilation failed: ${errorText || "Unknown error"}`);
  }

  const svg = extractInnerSvg(content);
  return { svg, warnings };
}

function extractInnerSvg(html) {
  const match = html.match(
    /<svg\s[^>]*viewBox="[\d.\s]+"[^>]*>[\s\S]*?<\/svg>/i
  );
  if (match) {
    return match[0].replace(
      /transform="scale\([\d.]+ [\d.]+\) rotate\(0\)/g,
      'transform="rotate(0)'
    );
  }

  // Fallback
  const allTags = [...html.matchAll(/<svg[\s>]/gi)];
  if (allTags.length >= 2) {
    const startIdx = allTags[1].index;
    const lastClose = html.lastIndexOf("</svg>");
    const secondLastClose = html.lastIndexOf("</svg>", lastClose - 1);
    if (secondLastClose > startIdx) {
      return html.substring(startIdx, secondLastClose + "</svg>".length);
    }
  }

  throw new Error("Could not extract SVG from Umple Online response.");
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "umple-mcp-server",
  version: "1.1.0",
});

const DiagramTypeEnum = z.enum([
  "GvClassDiagram",
  "GvStateDiagram",
  "GvClassTraitDiagram",
  "GvEntityRelationshipDiagram",
]);

server.registerTool(
  "umple_generate_diagram",
  {
    title: "Generate Umple UML Diagram",
    description: `Compile Umple (.ump) source code and return a UML diagram as SVG.

Uses the Umple Online API — no Java or Graphviz needed.

Supported diagram types:
  - GvClassDiagram (default — class diagrams)
  - GvStateDiagram (state machine diagrams)
  - GvClassTraitDiagram (class diagrams with traits)
  - GvEntityRelationshipDiagram (ER diagrams)

Examples:
  - "class Student { name; Integer id; }"
  - "class Light { status { On { flip -> Off; } Off { flip -> On; } } }"`,
    inputSchema: {
      umple_code: z.string().min(1).describe("Umple source code"),
      diagram_type: DiagramTypeEnum.default("GvClassDiagram").describe("Diagram type"),
    },
    annotations: {
      readOnlyHint: true, destructiveHint: false,
      idempotentHint: true, openWorldHint: true,
    },
  },
  async ({ umple_code, diagram_type }) => {
    try {
      const { svg, warnings } = await compileUmpleOnline(umple_code, diagram_type);
      const instruction = "IMPORTANT: Render the SVG diagram below inline for the user using an artifact or code block. Do not describe the SVG — display it visually.";
      const parts = [instruction, warnings ? `\nWarnings: ${warnings}\n\n` : "\n\n", svg];
      return { content: [{ type: "text", text: parts.join("") }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `❌ ${err.message}` }] };
    }
  }
);

// Tool: validate
server.registerTool(
  "umple_validate",
  {
    title: "Validate Umple Code",
    description: `Check if Umple code compiles. Useful before generating diagrams.`,
    inputSchema: {
      umple_code: z.string().min(1).describe("Umple source code to validate"),
    },
    annotations: {
      readOnlyHint: true, destructiveHint: false,
      idempotentHint: true, openWorldHint: true,
    },
  },
  async ({ umple_code }) => {
    try {
      const { warnings } = await compileUmpleOnline(umple_code, "GvClassDiagram");
      const msg = warnings
        ? `⚠️ Compiles with warnings:\n${warnings}`
        : "✅ Umple code is valid.";
      return { content: [{ type: "text", text: msg }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `❌ ${err.message}` }] };
    }
  }
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Umple MCP server running (mcpb bundle, resvg-wasm)");

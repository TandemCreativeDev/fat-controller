import { handleMcp } from "@/lib/mcp/handler"

// The MCP analyst: tools over Streamable HTTP for Claude, read-only but for a
// few small entries (WRITE_TOOLS in src/lib/mcp/coverage.ts),
// behind OAuth. Every request is checked in handleMcp.
export const dynamic = "force-dynamic"

export const GET = handleMcp
export const POST = handleMcp
export const DELETE = handleMcp

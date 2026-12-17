"""Optional stdio example with fictional data. Requires the Python MCP SDK v2."""
from mcp.server.mcpserver import MCPServer

server = MCPServer('stock')


@server.tool()
def lookup_stock(sku: str) -> dict[str, int | None]:
    """Return units on hand for an exact product code, or null if unknown."""
    return {'units': {'PEN': 12, 'PAD': 0}.get(sku)}


if __name__ == '__main__':
    server.run()

# Agent Office

Pixel-art trading floor for the Gogi agents.

The office renderer is [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents) v1.5.0 (`webview-ui/` and `core/`, MIT). See `VENDOR.md`. Trading UI lives in `webview-ui/src/trading/`.

## Run

From the workspace root, `./start.sh` boots research, validator, and this desk.

Or from this repo:

```bash
npm install
npm run dev
```

Open http://127.0.0.1:5173

The floor seats trading agents, Research, and Validator. The inspector opens on Overview. Trading agents get market data from Gogi MCP. Research uses its own sources, does not trade, and finds differences against that Gogi data. Gogi is the default MCP connection on a trading agent and needs that agent’s Gogi key. Tools and skills are picked from the Gogi catalog. A chat goal becomes a strategy the operator approves and then starts. The Data tab on a trading agent reads the enabled Gogi tools and keeps strategy docs the agent files or the operator uploads.

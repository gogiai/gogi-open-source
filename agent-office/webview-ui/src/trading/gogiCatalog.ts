export const GOGI_ENDPOINT = 'https://api.gogi.ai/api/mcp/stream'
export const GOGI_DATA_PAGE = 'https://www.gogi.ai/agents/marketplace'

export type GogiGroup = 'data' | 'account' | 'orders' | 'algos' | 'predictions'

export type GogiTool = {
  name: string
  label: string
  group: GogiGroup
  blurb: string
  /** Data tab can call this with no extra arguments. */
  pull?: boolean
  /** Data tab can call this when the operator types a symbol. */
  needsSymbol?: boolean
}

export const GOGI_GROUPS: GogiGroup[] = ['data', 'account', 'orders', 'algos', 'predictions']

export const GOGI_TOOLS: GogiTool[] = [
  { name: 'get_market_data', label: 'Market data', group: 'data', blurb: 'Quote, OHLC, and technicals.', needsSymbol: true },
  { name: 'analyze_chart_structure', label: 'Chart structure', group: 'data', blurb: 'Patterns, support, resistance, and indicators.', needsSymbol: true },
  { name: 'get_data_feed', label: 'Data feed', group: 'data', blurb: 'Query one subscribed or uploaded feed.' },
  { name: 'list_data_feeds', label: 'List data feeds', group: 'data', blurb: 'Plan, marketplace, and uploaded feeds.', pull: true },
  { name: 'read_file', label: 'Read file', group: 'data', blurb: 'Read a file uploaded on Gogi.' },
  { name: 'get_portfolio', label: 'Portfolio', group: 'account', blurb: 'Balances, equity, and buying power.', pull: true },
  { name: 'get_positions', label: 'Positions', group: 'account', blurb: 'Open positions across connected brokers.', pull: true },
  { name: 'get_policy', label: 'Policy', group: 'account', blurb: 'Limits and confirmation rules for this agent.', pull: true },
  { name: 'get_platform_disclosure', label: 'Disclosure', group: 'account', blurb: 'Gogi trading and MCP risk disclosure.', pull: true },
  { name: 'list_brokers', label: 'Brokers', group: 'account', blurb: 'Connected broker accounts and wallets.', pull: true },
  { name: 'execute_trade', label: 'Execute trade', group: 'orders', blurb: 'Place a broker order.' },
  { name: 'close_positions', label: 'Close positions', group: 'orders', blurb: 'Flatten open positions.' },
  { name: 'cancel_pending_trade', label: 'Cancel pending trade', group: 'orders', blurb: 'Cancel a trade still waiting for confirmation.' },
  { name: 'get_pending_trade_status', label: 'Pending trade status', group: 'orders', blurb: 'Status of one trade waiting for confirmation.' },
  { name: 'list_pending_trades', label: 'Pending trades', group: 'orders', blurb: 'Trades waiting for in-app confirmation.', pull: true },
  { name: 'log_event', label: 'Log event', group: 'orders', blurb: 'Write an activity event on Gogi.' },
  { name: 'list_my_algos', label: 'List algos', group: 'algos', blurb: 'Saved algorithms.', pull: true },
  { name: 'get_algo', label: 'Get algo', group: 'algos', blurb: 'Read one saved algorithm.' },
  { name: 'create_algo', label: 'Create algo', group: 'algos', blurb: 'Save an algorithm from the approved strategy.' },
  { name: 'update_algo', label: 'Update algo', group: 'algos', blurb: 'Edit a saved algorithm.' },
  { name: 'delete_algo', label: 'Archive algo', group: 'algos', blurb: 'Archive a saved algorithm.' },
  { name: 'run_backtest', label: 'Run backtest', group: 'algos', blurb: 'Run a historical backtest.' },
  { name: 'list_backtest_runs', label: 'List backtests', group: 'algos', blurb: 'Recent backtest runs.', pull: true },
  { name: 'get_backtest_run', label: 'Get backtest', group: 'algos', blurb: 'Read one backtest run.' },
  { name: 'list_instances', label: 'List instances', group: 'algos', blurb: 'Trading instances and whether they are live.', pull: true },
  { name: 'create_instance', label: 'Create instance', group: 'algos', blurb: 'Create a trading instance, paper first.' },
  { name: 'update_instance', label: 'Update instance', group: 'algos', blurb: 'Rename an instance or change its settings.' },
  { name: 'delete_instance', label: 'Delete instance', group: 'algos', blurb: 'Delete a trading instance.' },
  { name: 'start_instance', label: 'Start instance', group: 'algos', blurb: 'Start a stopped instance.' },
  { name: 'stop_instance', label: 'Stop instance', group: 'algos', blurb: 'Stop a running instance.' },
  { name: 'activate_algo', label: 'Activate algo', group: 'algos', blurb: 'Link an algo to an instance and allocate capital.' },
  { name: 'deactivate_algo', label: 'Deactivate algo', group: 'algos', blurb: 'Unlink an algo and stop that strategy.' },
  { name: 'get_linked_algo', label: 'Linked algo', group: 'algos', blurb: 'Read the algo linked to an instance.' },
  { name: 'update_linked_algo', label: 'Update linked algo', group: 'algos', blurb: 'Change a linked algo’s parameters.' },
  { name: 'create_and_start_algo', label: 'Create and start algo', group: 'algos', blurb: 'Create an algo, an instance, and start it.' },
  { name: 'search_predictions', label: 'Search predictions', group: 'predictions', blurb: 'Search Kalshi and Polymarket.' },
  { name: 'execute_prediction', label: 'Execute prediction', group: 'predictions', blurb: 'Place a prediction-market order.' },
]

const DATA_AND_ACCOUNT = GOGI_TOOLS.filter((tool) => tool.group === 'data' || tool.group === 'account').map((tool) => tool.name)
const ORDER_TOOLS = GOGI_TOOLS.filter((tool) => tool.group === 'orders').map((tool) => tool.name)
const ALGO_TOOLS = GOGI_TOOLS.filter((tool) => tool.group === 'algos').map((tool) => tool.name)

export function defaultGogiTools(algoTools: boolean): string[] {
  return algoTools ? [...DATA_AND_ACCOUNT, ...ORDER_TOOLS, ...ALGO_TOOLS] : [...DATA_AND_ACCOUNT, ...ORDER_TOOLS]
}

export function dataToolNames(): string[] {
  return GOGI_TOOLS.filter((tool) => tool.group === 'data' || tool.group === 'account').map((tool) => tool.name)
}

export function toolByName(name: string): GogiTool | undefined {
  return GOGI_TOOLS.find((tool) => tool.name === name)
}

export type ChatToolSpec = {
  name: string
  description: string
  schema: {
    type: 'object'
    properties: Record<string, { type:'string' | 'number' | 'boolean'; description: string }>
    required?: string[]
  }
}

const CHAT_READ: ChatToolSpec[] = [
  {
    name: 'get_market_data',
    description: 'Quote, OHLC, and technicals. symbol is BTC-USD, ETH-USD, SOL-USD, AAPL, or XAUUSD. timeframe is 1min, 5min, 15min, 30min, 1hour, 4hour, 1day, or weekly.',
    schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Market symbol, such as BTC-USD or AAPL.' },
        timeframe: { type: 'string', description: '1min, 5min, 15min, 30min, 1hour, 4hour, 1day, or weekly.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'analyze_chart_structure',
    description: 'Patterns and indicators for one symbol. timeframe is 1m, 5m, 15m, 30m, 1H, 4H, 1D, or 1W.',
    schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Market symbol, such as BTC-USD or AAPL.' },
        timeframe: { type: 'string', description: '1m, 5m, 15m, 30m, 1H, 4H, 1D, or 1W.' },
      },
      required: ['symbol'],
    },
  },
  spec('list_data_feeds', 'Plan, marketplace, and uploaded feeds.'),
  spec('get_portfolio', 'Balances, equity, and buying power across connected brokers.'),
  spec('get_positions', 'Open positions across connected brokers. No arguments.'),
  spec('get_policy', 'Limits and confirmation rules for this agent. No arguments.'),
  spec('get_platform_disclosure', 'Gogi trading and MCP risk disclosure.'),
  spec('list_brokers', 'Connected broker accounts. Use display_label, never an account number.'),
  spec('list_pending_trades', 'Trades waiting for in-app confirmation.'),
  {
    name: 'get_pending_trade_status',
    description: 'Status of one trade waiting for confirmation.',
    schema: {
      type: 'object',
      properties: {
        pending_trade_id: { type: 'string', description: 'Id from list_pending_trades.' },
      },
      required: ['pending_trade_id'],
    },
  },
  spec('list_my_algos', 'Saved algorithms for this agent.'),
  {
    name: 'get_algo',
    description: 'Read one saved algorithm. Call list_my_algos first if you do not have algo_id.',
    schema: {
      type: 'object',
      properties: { algo_id: { type: 'string', description: 'Id from list_my_algos.' } },
      required: ['algo_id'],
    },
  },
  spec('list_backtest_runs', 'Recent backtest runs. Empty means none were run.'),
  {
    name: 'get_backtest_run',
    description: 'Read one backtest run. Call list_backtest_runs first if you do not have run_id.',
    schema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: 'Id from list_backtest_runs.' } },
      required: ['run_id'],
    },
  },
  spec('list_instances', 'Trading instances and whether they are live.'),
]

function spec(name: string, description: string): ChatToolSpec {
  return { name, description, schema: { type: 'object', properties: {} } }
}

export function chatReadTools(): ChatToolSpec[] {
  return CHAT_READ
}

export function isChatReadTool(name: string): boolean {
  return CHAT_READ.some((tool) => tool.name === name)
}

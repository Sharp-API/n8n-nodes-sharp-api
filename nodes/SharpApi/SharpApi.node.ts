import {
	NodeConnectionTypes,
	type DeclarativeRestApiSettings,
	type IDataObject,
	type IExecutePaginationFunctions,
	type IExecuteSingleFunctions,
	type IHttpRequestOptions,
	type IN8nHttpFullResponse,
	type INodeExecutionData,
	type INodeProperties,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

/**
 * Unpacks SharpAPI's `{ data: ... }` envelope into individual n8n items unless
 * the user enabled `Full Response` (which preserves `pagination`, `filter_warning`, and `meta`).
 */
export async function unpackEnvelope(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const fullResponse = this.getNodeParameter('fullResponse', false) as boolean;
	const body = response.body as IDataObject | undefined;
	if (fullResponse || !body || typeof body !== 'object') {
		return items;
	}
	const data = body.data;
	if (Array.isArray(data)) {
		return data.map((entry) => ({
			json: (entry && typeof entry === 'object' ? entry : { value: entry }) as IDataObject,
		}));
	}
	if (data && typeof data === 'object') {
		return [{ json: data as IDataObject }];
	}
	return items;
}

/**
 * Flattens `GET /gamestate`'s nested `{ data: { [sport]: { [event_id]: state } } }` map
 * into one n8n item per game with `sport` and `event_id` attached (unless `Full Response` is enabled).
 */
export async function unpackGameState(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const fullResponse = this.getNodeParameter('fullResponse', false) as boolean;
	const body = response.body as IDataObject | undefined;
	if (fullResponse || !body || typeof body !== 'object') {
		return items;
	}
	const data = body.data;
	if (Array.isArray(data)) {
		return data.map((entry) => ({ json: entry as IDataObject }));
	}
	if (!data || typeof data !== 'object') {
		return [];
	}
	const flattened: INodeExecutionData[] = [];
	for (const [sport, gamesMap] of Object.entries(data as IDataObject)) {
		if (!gamesMap || typeof gamesMap !== 'object' || Array.isArray(gamesMap)) continue;
		for (const [eventId, state] of Object.entries(gamesMap as IDataObject)) {
			if (!state || typeof state !== 'object') continue;
			flattened.push({
				json: {
					sport,
					event_id: eventId,
					...(state as IDataObject),
				},
			});
		}
	}
	return flattened;
}

/**
 * Ensures `Return All` fetches maximum page size (200) per request so pagination uses minimal API calls.
 */
export async function applyReturnAllLimit(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const returnAll = this.getNodeParameter('returnAll', false) as boolean;
	if (returnAll) {
		requestOptions.qs = {
			...(requestOptions.qs ?? {}),
			limit: 200,
		};
	}
	return requestOptions;
}

export const MAX_RETURN_ALL_PAGES = 10;

const DEDUPE_PAGINATED_URLS = new Set([
	'/opportunities/ev',
	'/opportunities/arbitrage',
	'/opportunities/middles',
	'/opportunities/low_hold',
]);

/**
 * Custom declarative pagination for SharpAPI endpoints.
 * Follows `pagination.next_cursor` when present (e.g. ungrouped /odds, /events, /opportunities/ev,
 * /prediction-markets) and falls back to `pagination.next_offset` when no cursor is sent (e.g.
 * /odds?group_by=event, /odds/best, /opportunities/arbitrage, /opportunities/middles,
 * /opportunities/low_hold, /futures/odds). Caps at 10 pages (2,000 rows; 600 events when grouped)
 * and deduplicates IDs on re-ranking opportunity endpoints.
 */
export async function paginateSharpApi(
	this: IExecutePaginationFunctions,
	requestData: DeclarativeRestApiSettings.ResultOptions,
): Promise<INodeExecutionData[]> {
	const fullResponse = this.getNodeParameter('fullResponse', false) as boolean;
	const url = String(requestData.options.url || '');
	const baseQs: IDataObject = {
		...((requestData.options.qs as IDataObject | undefined) ?? {}),
		limit: 200,
	};
	const isGroupedOdds = url === '/odds' && baseQs.group_by === 'event';
	const shouldDedupe = !fullResponse && (DEDUPE_PAGINATED_URLS.has(url) || isGroupedOdds);
	const seenIds = new Set<string>();
	const results: INodeExecutionData[] = [];

	let nextCursor: string | undefined;
	let nextOffset: number | undefined;

	// n8n's RoutingNode.makeRoutingRequest closes over the outer `requestData.postReceive`
	// rather than the per-page request object, so temporarily clear it while fetching raw
	// envelopes (restoring in finally) and also pass `postReceive: []` on each page request.
	const savedPostReceive = requestData.postReceive;
	requestData.postReceive = [];
	try {
		for (let page = 0; page < MAX_RETURN_ALL_PAGES; page++) {
			const qs: IDataObject = { ...baseQs };
			if (nextCursor) {
				qs.cursor = nextCursor;
				delete qs.offset;
			} else if (nextOffset != null) {
				qs.offset = nextOffset;
				delete qs.cursor;
			}

			const pageRequest: DeclarativeRestApiSettings.ResultOptions = {
				...requestData,
				options: { ...requestData.options, qs },
				postReceive: [],
			};
			const pageItems = await (
				this.makeRoutingRequest as (
					this: IExecutePaginationFunctions,
					req: DeclarativeRestApiSettings.ResultOptions,
				) => Promise<INodeExecutionData[]>
			)(pageRequest);
			const rawBody = pageItems[0]?.json as IDataObject | undefined;
			if (!rawBody || typeof rawBody !== 'object') break;

			if (fullResponse) {
				results.push({ json: rawBody });
			} else if (Array.isArray(rawBody.data)) {
				for (const entry of rawBody.data) {
					const row = (entry && typeof entry === 'object' ? entry : { value: entry }) as IDataObject;
					const dedupeVal = isGroupedOdds ? row.event_id : row.id;
					if (shouldDedupe && dedupeVal != null) {
						const key = String(dedupeVal);
						if (seenIds.has(key)) continue;
						seenIds.add(key);
					}
					results.push({ json: row });
				}
			} else if (rawBody.data && typeof rawBody.data === 'object') {
				results.push({ json: rawBody.data as IDataObject });
			}

			const pagination = rawBody.pagination as IDataObject | undefined;
			if (pagination?.has_more !== true) break;

			if (typeof pagination.next_cursor === 'string' && pagination.next_cursor.length > 0) {
				nextCursor = pagination.next_cursor;
				nextOffset = undefined;
			} else if (typeof pagination.next_offset === 'number' && Number.isFinite(pagination.next_offset)) {
				nextOffset = pagination.next_offset;
				nextCursor = undefined;
			} else {
				break;
			}
		}
	} finally {
		requestData.postReceive = savedPostReceive;
	}

	return results;
}

const GAME_STATE_FILTER: INodeProperties = {
	displayName: 'Game State',
	name: 'is_live',
	type: 'options',
	default: '',
	description: 'Filter by live in-play games or pre-game/upcoming games (leave as Any to include both)',
	options: [
		{ name: 'Any (Live & Upcoming)', value: '' },
		{ name: 'Live Only', value: 'true' },
		{ name: 'Pre-Game / Upcoming Only', value: 'false' },
	],
	routing: { send: { type: 'query', property: 'is_live', value: '={{ $value || undefined }}' } },
};

const LINE_TYPE_FILTER: INodeProperties = {
	displayName: 'Line Type',
	name: 'is_main_line',
	type: 'options',
	default: '',
	description: 'Filter by primary/main lines or alternate lines (leave as Any to include both)',
	options: [
		{ name: 'Any (Main & Alternate)', value: '' },
		{ name: 'Main Lines Only', value: 'true' },
		{ name: 'Alternate Lines Only', value: 'false' },
	],
	routing: { send: { type: 'query', property: 'is_main_line', value: '={{ $value || undefined }}' } },
};

const GROUP_BY_FILTER: INodeProperties = {
	displayName: 'Group By',
	name: 'group_by',
	type: 'options',
	default: '',
	description: 'Use Event to group odds under each event with canonical start_time and event_name',
	options: [
		{ name: 'None (Flat Odds Rows)', value: '' },
		{ name: 'Event (Grouped with Canonical Start Time)', value: 'event' },
	],
	routing: { send: { type: 'query', property: 'group_by', value: '={{ $value || undefined }}' } },
};

const STATE_FILTER: INodeProperties = {
	displayName: 'US State (for Deeplinks)',
	name: 'state',
	type: 'string',
	default: '',
	placeholder: 'nj',
	description:
		'Optional 2-letter US state code (50 states + DC, e.g. nj, ny, pa) for state-specific BetMGM, Caesars, and BetRivers links (defaults to PA)',
	routing: { send: { type: 'query', property: 'state', value: '={{ $value || undefined }}' } },
};

const CURSOR_FILTER: INodeProperties = {
	displayName: 'Cursor',
	name: 'cursor',
	type: 'string',
	default: '',
	description: 'Pagination cursor returned in pagination.next_cursor when Full Response is enabled',
	routing: { send: { type: 'query', property: 'cursor', value: '={{ $value || undefined }}' } },
};

const DELTA_LINE_TYPE_FILTER: INodeProperties = {
	displayName: 'Line Type',
	name: 'is_main_line',
	type: 'options',
	default: '',
	description: 'Filter delta updates to main lines only (leave as Any to include both main and alternate lines)',
	options: [
		{ name: 'Any (Main & Alternate)', value: '' },
		{ name: 'Main Lines Only', value: 'true' },
	],
	routing: { send: { type: 'query', property: 'is_main_line', value: '={{ $value || undefined }}' } },
};

const LIMIT_FILTER = (defaultVal: number, maxVal = 200): INodeProperties => ({
	displayName: 'Limit',
	name: 'limit',
	type: 'number',
	default: defaultVal,
	typeOptions: { minValue: 1, maxValue: maxVal },
	description: `Maximum number of rows (or events when grouped) to return per page (1–${maxVal})`,
	routing: { send: { type: 'query', property: 'limit' } },
});

const LEAGUE_FILTER: INodeProperties = {
	displayName: 'League',
	name: 'league',
	type: 'string',
	default: '',
	placeholder: 'nba,nfl',
	description: 'Comma-separated league slugs (e.g. nba, nfl, nhl, mlb, epl, atp)',
	routing: { send: { type: 'query', property: 'league', value: '={{ $value || undefined }}' } },
};

const SPORT_FILTER: INodeProperties = {
	displayName: 'Sport',
	name: 'sport',
	type: 'string',
	default: '',
	placeholder: 'basketball',
	description: 'Comma-separated sport slugs (e.g. basketball, football, hockey, soccer)',
	routing: { send: { type: 'query', property: 'sport', value: '={{ $value || undefined }}' } },
};

const MARKET_FILTER: INodeProperties = {
	displayName: 'Market',
	name: 'market',
	type: 'string',
	default: '',
	placeholder: 'moneyline,spreads,totals,player_points',
	description: 'Comma-separated market slugs or category aliases (moneyline, spreads, totals, player_points)',
	routing: { send: { type: 'query', property: 'market', value: '={{ $value || undefined }}' } },
};

const SPORTSBOOK_FILTER = (placeholder = 'draftkings,fanduel'): INodeProperties => ({
	displayName: 'Sportsbook',
	name: 'sportsbook',
	type: 'string',
	default: '',
	placeholder,
	description:
		'Comma-separated sportsbook slugs enabled on your plan (Free: draftkings,fanduel; sharp books like pinnacle require Sharp)',
	routing: { send: { type: 'query', property: 'sportsbook', value: '={{ $value || undefined }}' } },
});

const PLAYER_NAME_FILTER: INodeProperties = {
	displayName: 'Player Name',
	name: 'player_name',
	type: 'string',
	default: '',
	placeholder: 'LeBron James',
	description: 'Filter player prop rows by player name',
	routing: { send: { type: 'query', property: 'player_name', value: '={{ $value || undefined }}' } },
};

const EVENT_ID_FILTER: INodeProperties = {
	displayName: 'Event ID',
	name: 'event_id',
	type: 'string',
	default: '',
	placeholder: 'nba_knicks_spurs_2026-12-25_b2',
	description: 'Filter results to one or more comma-separated SharpAPI event IDs',
	routing: { send: { type: 'query', property: 'event_id', value: '={{ $value || undefined }}' } },
};

const SEARCH_QUERY_FILTER: INodeProperties = {
	displayName: 'Search Query',
	name: 'q',
	type: 'string',
	default: '',
	placeholder: 'Knicks',
	description: 'Free-text search query matching event or market titles',
	routing: { send: { type: 'query', property: 'q', value: '={{ $value || undefined }}' } },
};

const PAGINATED_OPERATIONS = [
	'getOdds',
	'getBestOdds',
	'getEv',
	'getArbitrage',
	'getMiddles',
	'getLowHold',
	'getEvents',
	'getEventOdds',
	'getPredictionMarkets',
	'getFuturesOdds',
];

const UNPACKABLE_OPERATIONS = [
	'getOdds',
	'getBestOdds',
	'compareOdds',
	'getEv',
	'getArbitrage',
	'getMiddles',
	'getLowHold',
	'getEvents',
	'getEventOdds',
	'getGameState',
	'getPredictionMarkets',
	'listFutures',
	'getFuturesOdds',
	'getSports',
	'getLeagues',
	'getSportsbooks',
	'getMarkets',
	'getAccount',
	'getUsage',
];

export class SharpApi implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SharpAPI',
		name: 'sharpApi',
		icon: {
			light: 'file:../../icons/sharpapi.svg',
			dark: 'file:../../icons/sharpapi.dark.svg',
		},
		group: ['input'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Query real-time sportsbook odds, player props, +EV bets, arbitrage, middles, live scores, and prediction markets from SharpAPI',
		defaults: {
			name: 'SharpAPI',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'sharpApiOddsApi',
				required: true,
			},
		],
		requestDefaults: {
			baseURL: 'https://api.sharpapi.io/api/v1',
			headers: {
				Accept: 'application/json',
			},
		},
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Odds', value: 'odds' },
					{ name: 'Opportunity (+EV / Arb / Middle / Low-Hold)', value: 'opportunity' },
					{ name: 'Event & Live Score', value: 'event' },
					{ name: 'Prediction Market & Future', value: 'marketSpecial' },
					{ name: 'Catalog', value: 'catalog' },
					{ name: 'Account', value: 'account' },
				],
				default: 'odds',
			},

			/* ─────────────────── ODDS OPERATIONS ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['odds'] } },
				options: [
					{
						name: 'Get Odds',
						value: 'getOdds',
						action: 'Get live or upcoming sportsbook odds',
						routing: {
							request: { method: 'GET', url: '/odds' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Best Odds',
						value: 'getBestOdds',
						action: 'Get best available odds and consensus across books',
						routing: {
							request: { method: 'GET', url: '/odds/best' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Compare Odds',
						value: 'compareOdds',
						action: 'Compare odds side by side for an event and market',
						routing: {
							request: { method: 'GET', url: '/odds/comparison' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Odds Delta',
						value: 'getOddsDelta',
						action: 'Get odds changes and removals since an ISO 8601 timestamp',
						routing: {
							request: { method: 'GET', url: '/odds/delta' },
						},
					},
				],
				default: 'getOdds',
			},

			/* Required params for Get Best Odds (requires sport, league, or event_id) */
			{
				displayName: 'Filter By',
				name: 'bestOddsScope',
				type: 'options',
				noDataExpression: true,
				default: 'league',
				description: 'GET /odds/best requires at least one of League, Sport, or Event ID',
				displayOptions: { show: { resource: ['odds'], operation: ['getBestOdds'] } },
				options: [
					{ name: 'League', value: 'league' },
					{ name: 'Sport', value: 'sport' },
					{ name: 'Event ID', value: 'event_id' },
				],
			},
			{
				displayName: 'League',
				name: 'bestOddsLeague',
				type: 'string',
				required: true,
				default: 'nba',
				placeholder: 'nba,nfl',
				description: 'League slug (e.g. nba, nfl, nhl, mlb)',
				displayOptions: {
					show: { resource: ['odds'], operation: ['getBestOdds'], bestOddsScope: ['league'] },
				},
				routing: { send: { type: 'query', property: 'league' } },
			},
			{
				displayName: 'Sport',
				name: 'bestOddsSport',
				type: 'string',
				required: true,
				default: 'basketball',
				placeholder: 'basketball',
				description: 'Sport slug (e.g. basketball, football, hockey)',
				displayOptions: {
					show: { resource: ['odds'], operation: ['getBestOdds'], bestOddsScope: ['sport'] },
				},
				routing: { send: { type: 'query', property: 'sport' } },
			},
			{
				displayName: 'Event ID',
				name: 'bestOddsEventId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'nba_knicks_spurs_2026-12-25_b2',
				description: 'SharpAPI event ID from List Events',
				displayOptions: {
					show: { resource: ['odds'], operation: ['getBestOdds'], bestOddsScope: ['event_id'] },
				},
				routing: { send: { type: 'query', property: 'event_id' } },
			},

			/* Required param for Compare Odds */
			{
				displayName: 'Event ID',
				name: 'eventId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'nba_knicks_spurs_2026-12-25_b2',
				description: 'SharpAPI event ID to compare across sportsbooks',
				displayOptions: { show: { resource: ['odds'], operation: ['compareOdds'] } },
				routing: { send: { type: 'query', property: 'event_id' } },
			},

			/* Required param for Get Odds Delta */
			{
				displayName: 'Since (ISO 8601 Timestamp)',
				name: 'since',
				type: 'string',
				required: true,
				default: '',
				placeholder: '2026-12-24T20:00:00Z',
				description:
					'ISO 8601 UTC timestamp. Returns the full envelope (data, removed, pagination, meta.server_time). While has_more is true, keep Since the same and pass next_cursor as Cursor. Move Since forward to meta.server_time only when has_more is false.',
				displayOptions: { show: { resource: ['odds'], operation: ['getOddsDelta'] } },
				routing: { send: { type: 'query', property: 'since' } },
			},

			/* Operation-specific filter collections for Odds (zero ignored fields!) */
			{
				displayName: 'Filters',
				name: 'oddsFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['odds'], operation: ['getOdds'] } },
				options: [
					LEAGUE_FILTER,
					SPORT_FILTER,
					MARKET_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					EVENT_ID_FILTER,
					PLAYER_NAME_FILTER,
					LINE_TYPE_FILTER,
					GAME_STATE_FILTER,
					GROUP_BY_FILTER,
					STATE_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(50),
				],
			},
			{
				displayName: 'Filters',
				name: 'bestOddsFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['odds'], operation: ['getBestOdds'] } },
				options: [
					MARKET_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					LINE_TYPE_FILTER,
					GAME_STATE_FILTER,
					LIMIT_FILTER(50),
				],
			},
			{
				displayName: 'Filters',
				name: 'compareFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['odds'], operation: ['compareOdds'] } },
				options: [
					MARKET_FILTER,
					{
						displayName: 'Period',
						name: 'period',
						type: 'string',
						default: '',
						placeholder: 'full_game',
						description: 'Optional period filter (e.g. full_game, 1st_half, 1st_quarter)',
						routing: { send: { type: 'query', property: 'period', value: '={{ $value || undefined }}' } },
					},
				],
			},
			{
				displayName: 'Filters',
				name: 'deltaFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['odds'], operation: ['getOddsDelta'] } },
				options: [
					LEAGUE_FILTER,
					SPORT_FILTER,
					MARKET_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					EVENT_ID_FILTER,
					DELTA_LINE_TYPE_FILTER,
					GAME_STATE_FILTER,
					STATE_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(50, 500),
				],
			},

			/* ─────────────────── OPPORTUNITY OPERATIONS ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['opportunity'] } },
				options: [
					{
						name: 'Find +EV Bets',
						value: 'getEv',
						action: 'Find positive expected value (+EV) bets (Pro+)',
						routing: {
							request: { method: 'GET', url: '/opportunities/ev' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Find Arbitrage',
						value: 'getArbitrage',
						action: 'Find live and pregame arbitrage opportunities (Hobby+)',
						routing: {
							request: { method: 'GET', url: '/opportunities/arbitrage' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Find Middles',
						value: 'getMiddles',
						action: 'Find middle betting opportunities (Pro+)',
						routing: {
							request: { method: 'GET', url: '/opportunities/middles' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Find Low-Hold Markets',
						value: 'getLowHold',
						action: 'Find low-hold / promo-conversion markets (Pro+)',
						routing: {
							request: { method: 'GET', url: '/opportunities/low_hold' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
				],
				default: 'getEv',
			},
			{
				displayName: 'Filters',
				name: 'evFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['opportunity'], operation: ['getEv'] } },
				options: [
					LEAGUE_FILTER,
					SPORT_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					MARKET_FILTER,
					{
						displayName: 'Min EV %',
						name: 'min_ev',
						type: 'number',
						default: 2,
						description: 'Minimum expected value percentage (e.g. 2 for +2% EV)',
						routing: { send: { type: 'query', property: 'min_ev' } },
					},
					GAME_STATE_FILTER,
					STATE_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(25),
				],
			},
			{
				displayName: 'Filters',
				name: 'arbFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['opportunity'], operation: ['getArbitrage', 'getMiddles'] } },
				options: [
					LEAGUE_FILTER,
					SPORT_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					MARKET_FILTER,
					{
						displayName: 'Min Profit %',
						name: 'min_profit',
						type: 'number',
						default: 0.5,
						description: 'Minimum arbitrage or middle profit percentage',
						routing: { send: { type: 'query', property: 'min_profit' } },
					},
					GAME_STATE_FILTER,
					STATE_FILTER,
					LIMIT_FILTER(25),
				],
			},
			{
				displayName: 'Filters',
				name: 'lowHoldFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['opportunity'], operation: ['getLowHold'] } },
				options: [
					LEAGUE_FILTER,
					SPORT_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					MARKET_FILTER,
					{
						displayName: 'Max Hold %',
						name: 'max_hold',
						type: 'number',
						default: 1,
						description: 'Maximum combined sportsbook hold percentage (e.g. 1 for <= 1% hold)',
						routing: { send: { type: 'query', property: 'max_hold' } },
					},
					GAME_STATE_FILTER,
					STATE_FILTER,
					LIMIT_FILTER(25),
				],
			},

			/* ─────────────────── EVENTS & LIVE SCORES ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['event'] } },
				options: [
					{
						name: 'List Events',
						value: 'getEvents',
						action: 'List upcoming or live games',
						routing: {
							request: { method: 'GET', url: '/events' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Event Odds',
						value: 'getEventOdds',
						action: 'Get filtered, paginated odds for a specific event ID',
						routing: {
							request: { method: 'GET', url: '/odds' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Live Game State',
						value: 'getGameState',
						action: 'Get live scores, clocks, and periods (Game State add-on)',
						routing: {
							request: { method: 'GET', url: '/gamestate' },
							output: { postReceive: [unpackGameState] },
						},
					},
				],
				default: 'getEvents',
			},
			{
				displayName: 'Event ID',
				name: 'eventIdLookup',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'nba_knicks_spurs_2026-12-25_b2',
				description: 'SharpAPI event ID from List Events (passed safely via ?event_id= on GET /odds)',
				displayOptions: { show: { resource: ['event'], operation: ['getEventOdds'] } },
				routing: { send: { type: 'query', property: 'event_id' } },
			},
			{
				displayName: 'Filters',
				name: 'eventsListFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['event'], operation: ['getEvents'] } },
				options: [
					SPORT_FILTER,
					LEAGUE_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					MARKET_FILTER,
					GAME_STATE_FILTER,
					{
						displayName: 'Date Range',
						name: 'date_range',
						type: 'options',
						default: '',
						description: 'Filter events by Eastern Time date window',
						options: [
							{ name: 'Any', value: '' },
							{ name: 'Today', value: 'today' },
							{ name: 'Tomorrow', value: 'tomorrow' },
							{ name: 'This Week', value: 'week' },
						],
						routing: { send: { type: 'query', property: 'date_range', value: '={{ $value || undefined }}' } },
					},
					SEARCH_QUERY_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(50),
				],
			},
			{
				displayName: 'Filters',
				name: 'eventOddsFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['event'], operation: ['getEventOdds'] } },
				options: [
					MARKET_FILTER,
					SPORTSBOOK_FILTER('draftkings,fanduel'),
					PLAYER_NAME_FILTER,
					LINE_TYPE_FILTER,
					GAME_STATE_FILTER,
					GROUP_BY_FILTER,
					STATE_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(50),
				],
			},
			{
				displayName: 'Filters',
				name: 'gameStateFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['event'], operation: ['getGameState'] } },
				options: [SPORT_FILTER, LEAGUE_FILTER, GAME_STATE_FILTER],
			},

			/* ─────────────────── PREDICTION MARKETS & FUTURES ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['marketSpecial'] } },
				options: [
					{
						name: 'Get Prediction Markets',
						value: 'getPredictionMarkets',
						action: 'Get Kalshi and Polymarket sports/event markets (Hobby+)',
						routing: {
							request: { method: 'GET', url: '/prediction-markets' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'List Futures (Enterprise)',
						value: 'listFutures',
						action: 'List available futures markets and future IDs (Enterprise plan)',
						routing: {
							request: { method: 'GET', url: '/futures' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Futures Odds (Enterprise)',
						value: 'getFuturesOdds',
						action: 'Get championship and season futures odds (Enterprise plan)',
						routing: {
							request: { method: 'GET', url: '/futures/odds' },
							operations: { pagination: paginateSharpApi },
							output: { postReceive: [unpackEnvelope] },
						},
					},
				],
				default: 'getPredictionMarkets',
			},
			{
				displayName: 'Lookup By',
				name: 'futuresScope',
				type: 'options',
				noDataExpression: true,
				default: 'league',
				description: 'GET /futures/odds requires either a League or a Future ID (Enterprise plan)',
				displayOptions: { show: { resource: ['marketSpecial'], operation: ['getFuturesOdds'] } },
				options: [
					{ name: 'League', value: 'league' },
					{ name: 'Future ID', value: 'future_id' },
				],
			},
			{
				displayName: 'League',
				name: 'futuresLeague',
				type: 'string',
				required: true,
				default: 'nba',
				placeholder: 'nba,nfl',
				description: 'League slug for futures odds (e.g. nba, nfl, nhl, mlb)',
				displayOptions: {
					show: { resource: ['marketSpecial'], operation: ['getFuturesOdds'], futuresScope: ['league'] },
				},
				routing: { send: { type: 'query', property: 'league' } },
			},
			{
				displayName: 'Future ID',
				name: 'futuresId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'nba__championship_winner',
				description: 'SharpAPI future ID from List Futures (e.g. nba__championship_winner)',
				displayOptions: {
					show: { resource: ['marketSpecial'], operation: ['getFuturesOdds'], futuresScope: ['future_id'] },
				},
				routing: { send: { type: 'query', property: 'future_id' } },
			},
			{
				displayName: 'Filters',
				name: 'predFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['marketSpecial'], operation: ['getPredictionMarkets'] } },
				options: [
					{
						displayName: 'Sport',
						name: 'sport',
						type: 'string',
						default: '',
						placeholder: 'basketball',
						description: 'Single sport slug (e.g. basketball or football; this endpoint matches one sport)',
						routing: { send: { type: 'query', property: 'sport', value: '={{ $value || undefined }}' } },
					},
					LEAGUE_FILTER,
					SPORTSBOOK_FILTER('polymarket,kalshi'),
					SEARCH_QUERY_FILTER,
					CURSOR_FILTER,
					LIMIT_FILTER(50),
				],
			},
			{
				displayName: 'Filters',
				name: 'listFuturesFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['marketSpecial'], operation: ['listFutures'] } },
				options: [
					SPORT_FILTER,
					LEAGUE_FILTER,
					{
						displayName: 'Future Type',
						name: 'future_type',
						type: 'options',
						default: '',
						description: 'Filter futures by type (leave as Any to include all futures)',
						options: [
							{ name: 'Any', value: '' },
							{ name: 'Team', value: 'TEAM' },
							{ name: 'Player', value: 'PLAYER' },
							{ name: 'Other', value: 'UNKNOWN' },
						],
						routing: { send: { type: 'query', property: 'future_type', value: '={{ $value || undefined }}' } },
					},
				],
			},
			{
				displayName: 'Filters',
				name: 'futuresFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['marketSpecial'], operation: ['getFuturesOdds'] } },
				options: [SPORT_FILTER, SPORTSBOOK_FILTER('draftkings,fanduel'), LIMIT_FILTER(50)],
			},

			/* ─────────────────── CATALOG OPERATIONS ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['catalog'] } },
				options: [
					{
						name: 'List Sports',
						value: 'getSports',
						action: 'List available sports',
						routing: {
							request: { method: 'GET', url: '/sports' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'List Leagues',
						value: 'getLeagues',
						action: 'List available leagues',
						routing: {
							request: { method: 'GET', url: '/leagues' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'List Sportsbooks',
						value: 'getSportsbooks',
						action: 'List supported sportsbooks',
						routing: {
							request: { method: 'GET', url: '/sportsbooks' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'List Markets',
						value: 'getMarkets',
						action: 'List supported betting market types',
						routing: {
							request: { method: 'GET', url: '/markets' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
				],
				default: 'getSportsbooks',
			},

			/* ─────────────────── ACCOUNT OPERATIONS ─────────────────── */
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['account'] } },
				options: [
					{
						name: 'Get Account Info',
						value: 'getAccount',
						action: 'Get current plan tier, features, and rate limits',
						routing: {
							request: { method: 'GET', url: '/account' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
					{
						name: 'Get Usage',
						value: 'getUsage',
						action: 'Get API request usage statistics',
						routing: {
							request: { method: 'GET', url: '/account/usage' },
							output: { postReceive: [unpackEnvelope] },
						},
					},
				],
				default: 'getAccount',
			},

			/* ─────────────────── SHARED PAGINATION & ENVELOPE CONTROLS ─────────────────── */
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				description:
					'Whether to automatically paginate through all available pages (up to 10 pages / 2,000 rows using cursor or offset pagination). With Group By Event, Return All stops at 600 events, so filter by league.',
				displayOptions: { show: { operation: PAGINATED_OPERATIONS } },
				routing: {
					send: {
						paginate: '={{ $value }}',
						preSend: [applyReturnAllLimit],
					},
				},
			},
			{
				displayName: 'Full Response',
				name: 'fullResponse',
				type: 'boolean',
				default: false,
				description:
					'Whether to return the raw API envelope (including pagination.has_more, pagination.next_cursor, filter_warning.excluded_sportsbooks, and meta) instead of unpacking data rows',
				displayOptions: { show: { operation: UNPACKABLE_OPERATIONS } },
			},
		],
	};
}

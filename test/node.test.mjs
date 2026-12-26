import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
	MAX_RETURN_ALL_PAGES,
	SharpApi,
	applyReturnAllLimit,
	paginateSharpApi,
	unpackEnvelope,
	unpackGameState,
} from '../dist/nodes/SharpApi/SharpApi.node.js';
import { SharpApiApi } from '../dist/credentials/SharpApiApi.credentials.js';

const PKG_NAME = '@sharp-api/n8n-nodes-sharp-api';
const NODE_TYPE = `${PKG_NAME}.sharpApi`;

test('Package metadata, official triangle SVG icons, and credentials are publish-ready', () => {
	const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	assert.equal(pkg.name, PKG_NAME);
	assert.equal(pkg.dependencies, undefined, 'n8n verified nodes must have 0 runtime dependencies');
	assert.equal(pkg.publishConfig?.access, 'public');
	assert.ok(pkg.scripts?.prepublishOnly, 'prepublishOnly gate required');
	assert.ok(fs.existsSync(new URL('../LICENSE', import.meta.url)), 'MIT LICENSE file required');

	// Verify official 3-dot triangle logo SVG
	for (const icon of ['dist/icons/sharpapi.svg', 'dist/icons/sharpapi.dark.svg']) {
		const svg = fs.readFileSync(new URL(`../${icon}`, import.meta.url), 'utf8');
		const circles = (svg.match(/<circle /g) || []).length;
		assert.equal(circles, 3, `${icon} must contain the 3-dot triangle logo`);
	}

	// Verify codex JSON copied into dist/ and uses scoped node type
	const codex = JSON.parse(
		fs.readFileSync(new URL('../dist/nodes/SharpApi/SharpApi.node.json', import.meta.url), 'utf8'),
	);
	assert.equal(codex.node, NODE_TYPE);

	// Verify credentials
	const cred = new SharpApiApi();
	assert.equal(cred.name, 'sharpApiOddsApi');
	assert.equal(cred.authenticate.properties.headers['X-API-Key'], '={{$credentials.apiKey}}');
	assert.equal(cred.test.request.baseURL, 'https://api.sharpapi.io/api/v1');
	assert.equal(cred.test.request.url, '/account');
	const keyProp = cred.properties.find((p) => p.name === 'apiKey');
	assert.equal(keyProp?.typeOptions?.password, true);
});

test('All 20 operations have accurate URLs, pagination, AI descriptions, and zero ignored filters', () => {
	const node = new SharpApi();
	assert.equal(node.description.name, 'sharpApi');
	assert.equal(node.description.usableAsTool, true);
	assert.equal(node.description.credentials?.[0]?.name, 'sharpApiOddsApi');

	const props = node.description.properties;
	const opMap = new Map();
	for (const p of props) {
		if (p.name === 'operation' && 'options' in p && Array.isArray(p.options)) {
			for (const opt of p.options) {
				if ('value' in opt) opMap.set(opt.value, opt);
			}
		}
	}
	assert.equal(opMap.size, 20, `expected 20 operations, got ${opMap.size}`);

	// Verify exact URLs
	assert.equal(opMap.get('getEventOdds').routing.request.url, '/odds');
	assert.equal(opMap.get('getLowHold').routing.request.url, '/opportunities/low_hold');
	assert.equal(opMap.get('listFutures').routing.request.url, '/futures');
	assert.equal(opMap.get('getFuturesOdds').name, 'Get Futures Odds (Enterprise)');

	// Get Odds Delta returns full envelope and documents has_more cursor loop
	assert.equal(opMap.get('getOddsDelta').routing.output, undefined);
	const sinceProp = props.find((p) => p.name === 'since');
	assert.ok(sinceProp && !sinceProp.displayName.includes('Unix'), 'since must not claim Unix seconds');
	assert.ok(sinceProp.description.includes('While has_more is true'), 'since must explain has_more polling rule');

	// Verify custom paginateSharpApi function is wired on every paginated operation
	for (const op of [
		'getOdds',
		'getEventOdds',
		'getBestOdds',
		'getEv',
		'getArbitrage',
		'getMiddles',
		'getLowHold',
		'getEvents',
		'getPredictionMarkets',
		'getFuturesOdds',
	]) {
		assert.equal(opMap.get(op).routing.operations.pagination, paginateSharpApi, `${op} must use paginateSharpApi`);
	}

	// Verify ZERO boolean is_live or is_main_line anywhere, limits match endpoint caps, and every filter has a description
	const filterOptionsFor = (collectionName) => {
		const col = props.find((p) => p.name === collectionName);
		assert.ok(col && 'options' in col, `missing filter collection ${collectionName}`);
		return col.options.map((o) => o.name);
	};

	for (const p of props) {
		if (p.type === 'collection' && 'options' in p && Array.isArray(p.options)) {
			for (const f of p.options) {
				if (f.name === 'is_live' || f.name === 'is_main_line') {
					assert.equal(f.type, 'options', `${p.name}.${f.name} must be options dropdown, not boolean`);
					assert.equal(f.default, '', `${p.name}.${f.name} must default to '' (Any)`);
				}
				if (p.name === 'deltaFilters' && f.name === 'is_main_line') {
					assert.deepEqual(
						f.options.map((o) => o.value),
						['', 'true'],
						'Get Odds Delta must not offer unsupported Alternate Lines Only',
					);
				}
				if (f.name === 'limit') {
					const expectedCap = p.name === 'deltaFilters' ? 500 : 200;
					assert.equal(f.typeOptions?.maxValue, expectedCap, `${p.name}.limit must cap at ${expectedCap}`);
				}
				assert.ok(f.description && f.description.length > 8, `${p.name}.${f.name} needs AI description`);
			}
		}
	}

	// Verify Return All hides on non-paginated List Futures and documents 600-event grouped cap
	const returnAllProp = props.find((p) => p.name === 'returnAll');
	assert.ok(returnAllProp, 'missing returnAll property');
	assert.ok(
		!returnAllProp.displayOptions?.show?.operation?.includes('listFutures'),
		'listFutures has no API pagination and must not show Return All',
	);
	assert.ok(
		(returnAllProp.hint || returnAllProp.description)?.includes('600 events'),
		'returnAll hint/description must warn about 600-event cap when Group By Event is used',
	);

	// Verify List Futures future_type uses valid API enum dropdown (TEAM / PLAYER / UNKNOWN)
	const listFuturesCol = props.find((p) => p.name === 'listFuturesFilters');
	const futureTypeProp = listFuturesCol?.options?.find((f) => f.name === 'future_type');
	assert.equal(futureTypeProp?.type, 'options', 'listFutures.future_type must be an options dropdown');
	assert.deepEqual(
		futureTypeProp?.options?.map((o) => o.value),
		['', 'TEAM', 'PLAYER', 'UNKNOWN'],
	);

	// Each operation lists only the filters its endpoint reads
	assert.deepEqual(filterOptionsFor('compareFilters'), ['market', 'period']);
	assert.deepEqual(filterOptionsFor('gameStateFilters'), ['sport', 'league', 'is_live']);
	assert.ok(!filterOptionsFor('bestOddsFilters').includes('player_name'));
	assert.ok(!filterOptionsFor('bestOddsFilters').includes('state'));
	assert.ok(!filterOptionsFor('deltaFilters').includes('player_name'));
	assert.ok(!filterOptionsFor('eventOddsFilters').includes('league'));
	assert.ok(!filterOptionsFor('eventOddsFilters').includes('sport'));
	assert.ok(!filterOptionsFor('futuresFilters').includes('q'));
});

test('paginateSharpApi walks 3 cursor pages, 3 grouped offset pages, deduplicates arbs, and enforces 10-page cap', async () => {
	// Faithfully mirrors n8n-core RoutingNode.makeRequest: `makeRoutingRequest` closes over
	// `outerRequestData.postReceive` and runs any postReceive actions left on it!
	const runPaginated = async (pages, requestData, fullResponse = false) => {
		const calls = [];
		const outerRequestData = {
			...requestData,
			postReceive: [{ actions: [unpackEnvelope], data: {} }],
		};
		const ctx = {
			getNodeParameter: (name, fallback) => (name === 'fullResponse' ? fullResponse : fallback),
			makeRoutingRequest: async (req) => {
				assert.deepEqual(
					req.postReceive,
					[],
					'paginateSharpApi must pass postReceive: [] on page request',
				);
				calls.push({ ...req.options.qs });
				const body = pages[calls.length - 1];
				let items = [{ json: body }];
				for (const pr of outerRequestData.postReceive) {
					for (const action of pr.actions) {
						items = await action.call(ctx, items, { body });
					}
				}
				return items;
			},
		};
		const items = await paginateSharpApi.call(ctx, outerRequestData);
		assert.equal(
			outerRequestData.postReceive.length,
			1,
			'paginateSharpApi must restore requestData.postReceive in finally',
		);
		return { calls, items };
	};

	// 1. Ungrouped /odds: 3 pages via next_cursor
	const cur = await runPaginated(
		[
			{ data: [{ id: 'a' }, { id: 'b' }], pagination: { has_more: true, next_cursor: 'c2' } },
			{ data: [{ id: 'c' }, { id: 'd' }], pagination: { has_more: true, next_cursor: 'c3' } },
			{ data: [{ id: 'e' }], pagination: { has_more: false } },
		],
		{ options: { url: '/odds', qs: { league: 'nba' } }, preSend: [] },
	);
	assert.deepEqual(cur.items.map((i) => i.json.id), ['a', 'b', 'c', 'd', 'e']);
	assert.deepEqual(cur.calls, [
		{ league: 'nba', limit: 200 },
		{ league: 'nba', limit: 200, cursor: 'c2' },
		{ league: 'nba', limit: 200, cursor: 'c3' },
	]);

	// 2. Grouped /odds?group_by=event: 3 pages via next_offset (no next_cursor!) and deduplicates repeated event_ids
	const grp = await runPaginated(
		[
			{ data: [{ event_id: 'e1' }, { event_id: 'e2' }], pagination: { has_more: true, next_offset: 200 } },
			{ data: [{ event_id: 'e2' }, { event_id: 'e3' }], pagination: { has_more: true, next_offset: 400 } },
			{ data: [{ event_id: 'e4' }], pagination: { has_more: false } },
		],
		{ options: { url: '/odds', qs: { league: 'nba', group_by: 'event' } }, preSend: [] },
	);
	assert.deepEqual(grp.items.map((i) => i.json.event_id), ['e1', 'e2', 'e3', 'e4']);
	assert.deepEqual(grp.calls, [
		{ league: 'nba', group_by: 'event', limit: 200 },
		{ league: 'nba', group_by: 'event', limit: 200, offset: 200 },
		{ league: 'nba', group_by: 'event', limit: 200, offset: 400 },
	]);

	// 3. Re-ranked arbitrage pages deduplicate repeated IDs across offset pages
	const arb = await runPaginated(
		[
			{ data: [{ id: 'arb1' }, { id: 'arb2' }], pagination: { has_more: true, next_offset: 200 } },
			{ data: [{ id: 'arb2' }, { id: 'arb3' }], pagination: { has_more: false } },
		],
		{ options: { url: '/opportunities/arbitrage', qs: {} }, preSend: [] },
	);
	assert.deepEqual(arb.items.map((i) => i.json.id), ['arb1', 'arb2', 'arb3']);

	// 3b. Re-ranked +EV pages also deduplicate repeated IDs across cursor pages
	const ev = await runPaginated(
		[
			{ data: [{ id: 'ev1' }, { id: 'ev2' }], pagination: { has_more: true, next_cursor: 'ev_c2' } },
			{ data: [{ id: 'ev2' }, { id: 'ev3' }], pagination: { has_more: false } },
		],
		{ options: { url: '/opportunities/ev', qs: {} }, preSend: [] },
	);
	assert.deepEqual(ev.items.map((i) => i.json.id), ['ev1', 'ev2', 'ev3']);

	// 4. Hard 10-page cap stops cleanly even if has_more stays true
	const endlessPages = Array.from({ length: 15 }, (_, idx) => ({
		data: [{ id: `p${idx}` }],
		pagination: { has_more: true, next_cursor: `c${idx + 1}` },
	}));
	const cap = await runPaginated(endlessPages, { options: { url: '/odds', qs: {} }, preSend: [] });
	assert.equal(cap.calls.length, MAX_RETURN_ALL_PAGES);
	assert.equal(cap.items.length, MAX_RETURN_ALL_PAGES);
});

test('unpackEnvelope, unpackGameState, and applyReturnAllLimit behave cleanly', async () => {
	const mockCtx = (params) => ({
		getNodeParameter: (name, fallback) => (name in params ? params[name] : fallback),
	});

	// 1. unpackEnvelope unpacks array when fullResponse=false and preserves filter_warning/pagination when true
	const envelope = {
		data: [{ id: '1' }, { id: '2' }],
		pagination: { has_more: true, next_cursor: 'cur_2' },
		filter_warning: { excluded_sportsbooks: [{ sportsbook: 'pinnacle', reason: 'tier_restricted' }] },
	};
	const unpacked = await unpackEnvelope.call(mockCtx({ fullResponse: false }), [{ json: envelope }], { body: envelope });
	assert.equal(unpacked.length, 2);
	assert.equal(unpacked[0].json.id, '1');

	const kept = await unpackEnvelope.call(mockCtx({ fullResponse: true }), [{ json: envelope }], { body: envelope });
	assert.equal(kept.length, 1);
	assert.equal(kept[0].json.pagination.next_cursor, 'cur_2');
	assert.equal(kept[0].json.filter_warning.excluded_sportsbooks[0].sportsbook, 'pinnacle');

	// 2. unpackEnvelope unpacks object data (like /account)
	const acctEnv = { data: { tier: 'free', requests_per_minute: 12 } };
	const acct = await unpackEnvelope.call(mockCtx({ fullResponse: false }), [{ json: acctEnv }], { body: acctEnv });
	assert.equal(acct.length, 1);
	assert.equal(acct[0].json.tier, 'free');

	// 3. unpackGameState flattens { data: { sport: { event_id: state } } } into 1 item per game
	const gsBody = {
		data: {
			basketball: { nba_ev_1: { score_home: 88, period: 3 } },
			football: { nfl_ev_2: { score_away: 14, quarter: 2 } },
		},
	};
	const gsItems = await unpackGameState.call(mockCtx({ fullResponse: false }), [{ json: gsBody }], { body: gsBody });
	assert.equal(gsItems.length, 2);
	assert.deepEqual(
		gsItems.map((i) => [i.json.sport, i.json.event_id]),
		[
			['basketball', 'nba_ev_1'],
			['football', 'nfl_ev_2'],
		],
	);

	// 4. applyReturnAllLimit forces limit=200 when returnAll=true
	const reqOn = await applyReturnAllLimit.call(mockCtx({ returnAll: true }), { url: '/odds', qs: { league: 'nba' } });
	assert.equal(reqOn.qs.limit, 200);
	const reqOff = await applyReturnAllLimit.call(mockCtx({ returnAll: false }), { url: '/odds', qs: { limit: 25 } });
	assert.equal(reqOff.qs.limit, 25);
});

function runTemplateCodeNode(templateFile, inputRows, staticData = {}) {
	const wf = JSON.parse(fs.readFileSync(new URL(`../templates/${templateFile}`, import.meta.url), 'utf8'));
	const codeNode = wf.nodes.find((n) => n.type === 'n8n-nodes-base.code');
	assert.ok(codeNode, `${templateFile} missing code node`);
	const sandbox = {
		$getWorkflowStaticData: () => staticData,
		$input: { all: () => inputRows.map((json) => ({ json })) },
	};
	const fn = vm.runInNewContext(`(function() { ${codeNode.parameters.jsCode} })`, sandbox);
	return { wf, staticData, result: fn() };
}

test('All 3 templates use @sharp-api/n8n-nodes-sharp-api, sharpApiOddsApi, and pass adversarial payloads', () => {
	// 1. Telegram Arbitrage: 3-way soccer, player prop with line, suspicious skipped, missing stake skipped, dedupe only marks sent 5!
	const arbInputs = [
		// Suspicious -> MUST skip
		{
			id: 'arb_sus',
			event_name: 'Bad Line',
			warnings: ['HIGH_PROFIT_SUSPICIOUS'],
			estimated_net_profit_percent: 45,
			legs: [
				{ sportsbook: 'dk', selection: 'A', odds_american: 500, stake_percent: 50 },
				{ sportsbook: 'fd', selection: 'B', odds_american: 500, stake_percent: 50 },
			],
		},
		// Missing stake_percent -> MUST skip (never invent 50%!)
		{
			id: 'arb_nostake',
			event_name: 'No Stake',
			estimated_net_profit_percent: 2.0,
			legs: [
				{ sportsbook: 'dk', selection: 'A', odds_american: 110 },
				{ sportsbook: 'fd', selection: 'B', odds_american: 110, stake_percent: 50 },
			],
		},
		// Valid 3-way soccer arb with HTML characters (< & >)
		{
			id: 'arb_3way',
			event_name: 'Arsenal <FC> & Chelsea',
			market_type: 'moneyline_3-way',
			market_label: 'Moneyline 3-Way',
			estimated_net_profit_percent: 2.1,
			legs: [
				{ sportsbook: 'draftkings', selection: 'Arsenal', odds_american: 200, stake_percent: 34.15 },
				{ sportsbook: 'fanduel', selection: 'Draw', odds_american: 250, stake_percent: 29.27 },
				{ sportsbook: 'betmgm', selection: 'Chelsea', odds_american: 180, stake_percent: 36.58 },
			],
		},
		// Valid player-prop arb with player_name & line
		{
			id: 'arb_prop',
			event_name: 'Lakers @ Celtics',
			market_type: 'player_points',
			market_label: 'Player Points',
			player_name: 'LeBron James',
			estimated_net_profit_percent: 1.8,
			legs: [
				{ sportsbook: 'draftkings', selection: 'Over', line: 25.5, odds_american: 110, stake_percent: 49.0 },
				{ sportsbook: 'fanduel', selection: 'Under', line: 25.5, odds_american: 102, stake_percent: 51.0 },
			],
		},
		// 5 more valid arbs (total 7 valid -> cap 5 sent, 2 left unseen!)
		...Array.from({ length: 5 }, (_, i) => ({
			id: `arb_extra_${i}`,
			event_name: `Game ${i}`,
			market_type: 'point_spread',
			estimated_net_profit_percent: 1.5,
			legs: [
				{ sportsbook: 'dk', selection: 'Home', line: 3.5, odds_american: 105, stake_percent: 50 },
				{ sportsbook: 'fd', selection: 'Away', line: -3.5, odds_american: 105, stake_percent: 50 },
			],
		})),
	];
	const tg = runTemplateCodeNode('telegram-arb-alerts.json', arbInputs);
	assert.equal(tg.result.length, 5, 'Telegram caps at 5 alerts per run');
	assert.equal(Object.keys(tg.staticData.seen).length, 5, 'ONLY the 5 sent arbs may be marked seen');
	assert.equal(tg.staticData.seen.arb_extra_3, undefined, 'Unsent arb must remain unseen for next run');
	const msg3w = tg.result[0].json.text;
	assert.ok(msg3w.includes('(3-way)'), msg3w);
	assert.ok(msg3w.includes('Leg 3:'), '3rd soccer leg must be printed');
	assert.ok(msg3w.includes('if all 3 legs fill'), msg3w);
	assert.ok(msg3w.includes('&lt;FC&gt; &amp; Chelsea'), 'HTML must be escaped');
	assert.ok(msg3w.includes('<a href="https://sharpapi.io">Data provided by SharpAPI</a>'), msg3w);
	const msgProp = tg.result[1].json.text;
	assert.ok(msgProp.includes('LeBron James Over 25.5'), msgProp);

	// 2. Discord +EV: skips is_pickem & stale, includes Market, omits Sharp Ref when absent, marks only sent 5
	const evInputs = [
		{ id: 'ev_pickem', is_pickem: true, ev_percentage: 9.0, display_selection: 'Bad Pickem' },
		{ id: 'ev_stale', possibly_stale: true, ev_percentage: 8.0, display_selection: 'Stale' },
		...Array.from({ length: 7 }, (_, i) => ({
			id: `ev_${i}`,
			event_name: 'Lakers @ Celtics',
			market_type: 'player_rebounds',
			display_selection: 'LeBron James Over 7.5',
			sportsbook: 'draftkings',
			odds_american: 120,
			no_vig_odds: 105,
			ev_percentage: 4.5,
			sharp_book: i === 0 ? '' : 'pinnacle',
		})),
	];
	const dc = runTemplateCodeNode('discord-ev-alerts.json', evInputs);
	assert.equal(dc.result.length, 5);
	assert.equal(Object.keys(dc.staticData.seen).length, 5, 'ONLY the 5 sent +EV alerts may be marked seen');
	const embed0 = dc.result[0].json.embeds[0];
	const marketField = embed0.fields.find((f) => f.name === 'Market');
	assert.equal(marketField?.value, 'Player Rebounds');
	assert.equal(embed0.fields.find((f) => f.name === 'Sharp Ref'), undefined, 'Must not fabricate Pinnacle when unknown');

	// 3. Google Sheets Odds Logger: group_by=event with canonical start_time (no event_start_time), skips inactive & pickem
	const sheetInputs = [
		{
			event_id: 'nba_1',
			event_name: 'Knicks @ Celtics',
			league: 'nba',
			start_time: '2027-01-25T00:30:00Z',
			odds: [
				{ sportsbook: 'draftkings', market_type: 'moneyline', selection: 'Knicks', odds_american: 140, odds_decimal: 2.4, is_active: true },
				{ sportsbook: 'fanduel', market_type: 'moneyline', selection: 'Knicks', odds_american: 145, odds_decimal: 2.45, is_active: false },
				{ sportsbook: 'prizepicks', market_type: 'player_points', selection: 'Over', odds_american: -119, is_active: true, is_pickem: true },
			],
		},
	];
	const sh = runTemplateCodeNode('google-sheets-odds-logger.json', sheetInputs);
	assert.equal(sh.result.length, 1, 'Suspended and pickem rows must be skipped');
	assert.equal(sh.result[0].json.start_time, '2027-01-25T00:30:00Z');
	assert.equal(sh.result[0].json.game, 'Knicks @ Celtics');

	// Verify node type & credentials in all 3 templates
	for (const wf of [tg.wf, dc.wf, sh.wf]) {
		const sharpNode = wf.nodes.find((n) => n.type === NODE_TYPE);
		assert.ok(sharpNode, `${wf.name} missing ${NODE_TYPE}`);
		assert.ok(sharpNode.credentials?.sharpApiOddsApi, `${wf.name} missing sharpApiOddsApi credential`);
		assert.ok(!JSON.stringify(wf).includes('sk_live_'), `${wf.name} must never contain a real key`);
	}
	const sheetsOutNode = sh.wf.nodes.find((n) => n.type === 'n8n-nodes-base.googleSheets');
	assert.ok(sheetsOutNode?.credentials?.googleSheetsOAuth2Api, 'Sheets template needs Google Sheets credential placeholder');
});

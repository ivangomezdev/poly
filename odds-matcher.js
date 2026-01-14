import Fuse from 'fuse.js';
import fetch from 'node-fetch';
import fs from 'fs/promises';
import path from 'path';
import OptimizedStakeWebSocketConsumer from './stakesocket.js';
import BetManager from './betManager.js';

const GAMMA_API = 'https://gamma-api.polymarket.com';
const MATCHED_ODDS_FILE = path.join(process.cwd(), 'matched_odds.json');
const OPPORTUNITIES_FILE = path.join(process.cwd(), 'opportunities.json');
const STAKE_TEAMS_DEBUG_FILE = path.join(process.cwd(), 'debug_stake_teams.json');
const POLYMARKET_TEAMS_DEBUG_FILE = path.join(process.cwd(), 'debug_polymarket_teams.json');
const POLYMARKET_POLL_INTERVAL = 1500; // 1.5 seconds

// Configuration
const AUTO_BET_ENABLED = true;
const MIN_ODDS_DIFFERENCE = 0.05; 
const BET_AMOUNT = 1; 

// Store for current odds from both sources
const stakeOddsStore = new Map(); 
const polymarketOddsStore = new Map(); 

const fuseOptions = {
    includeScore: true,
    threshold: 0.4,
    keys: ['name'],
    ignoreLocation: true,
    minMatchCharLength: 3
};

function normalizeTeamName(name) {
    if (!name) return '';
    return name
        .toLowerCase()
        .replace(/\s+fc$/i, '')
        .replace(/^fc\s+/i, '')
        .replace(/\s+cf$/i, '')
        .replace(/^cf\s+/i, '')
        .replace(/\s+sc$/i, '')
        .replace(/^sc\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchTeamName(stakeTeam, polymarketTeams) {
    const normalizedStake = normalizeTeamName(stakeTeam);
    const normalizedPolyTeams = polymarketTeams.map(t => ({
        name: normalizeTeamName(t.name),
        original: t
    }));
    
    const fuse = new Fuse(normalizedPolyTeams, fuseOptions);
    const results = fuse.search(normalizedStake);
    
    if (results.length > 0 && results[0].score < 0.4) {
        return results[0].item.original;
    }
    return null;
}

function isDraw(name) {
    const lower = (name || '').toLowerCase();
    return lower === 'draw' || 
           lower === 'empate' || 
           lower === 'x' ||
           lower.includes('draw') ||
           lower.includes('empate');
}

async function getSportsLeagues() {
    const res = await fetch(`${GAMMA_API}/sports`);
    return res.json();
}

async function getLiveEvents(seriesId) {
    const url = `${GAMMA_API}/events?series_id=${seriesId}&tag_id=100639&active=true&closed=false&order=startTime&ascending=true&limit=100`;
    const res = await fetch(url);
    return res.json();
}

function getTodayDateString() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return today;
}

function getTomorrowDateString() {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    return tomorrow;
}

function extractDateFromSlug(slug) {
    const dateMatch = slug.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!dateMatch) return null;
    const [_, year, month, day] = dateMatch;
    return new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
}

function isMatchEvent(event) {
    const title = (event.title || '').toLowerCase();
    const markets = event.markets || [];
    const hasVs = title.includes(' vs ') || title.includes(' v ');
    const has3WayMarket = markets.length === 3 || 
        markets.some(m => (m.groupItemTitle || '').toLowerCase() === 'draw');
    return hasVs || has3WayMarket;
}

function parsePolymarketMatch(event) {
    const markets = event.markets || [];
    if (markets.length < 2) return null;

    const activeMarkets = markets
        .filter(m => !m.closed && m.active !== false)
        .map(m => {
            const prices = JSON.parse(m.outcomePrices || '[]');
            const yesPrice = parseFloat(prices[0]) || 0;
            const name = (m.groupItemTitle || '').trim();
            const isDrawMarket = isDraw(name);
            return {
                name: name,
                odds: parseFloat((1 / yesPrice).toFixed(2)),
                probability: `${(yesPrice * 100).toFixed(1)}%`,
                isDraw: isDrawMarket && !name.includes(' vs '),
                marketId: m.id || m.conditionId
            };
        })
        .filter(m => m.odds > 1);

    if (activeMarkets.length < 2) return null;

    const draw = activeMarkets.find(m => m.isDraw);
    const teams = activeMarkets.filter(m => !m.isDraw);

    if (teams.length < 2) return null;

    teams.sort((a, b) => b.odds - a.odds);

    return {
        eventId: event.id,
        title: event.title,
        slug: event.slug,
        startTime: event.startDate || event.endDate,
        team1: {
            name: teams[0].name,
            odds: teams[0].odds,
            probability: teams[0].probability,
            marketId: teams[0].marketId
        },
        draw: draw ? {
            name: 'Draw',
            odds: draw.odds,
            probability: draw.probability,
            marketId: draw.marketId
        } : null,
        team2: {
            name: teams[1].name,
            odds: teams[1].odds,
            probability: teams[1].probability,
            marketId: teams[1].marketId
        }
    };
}

async function saveDebugTeams(teams, source) {
    try {
        const debugFile = source === 'stake' ? STAKE_TEAMS_DEBUG_FILE : POLYMARKET_TEAMS_DEBUG_FILE;
        let existingData = [];
        try {
            const content = await fs.readFile(debugFile, 'utf-8');
            existingData = JSON.parse(content);
            if (!Array.isArray(existingData)) {
                existingData = [];
            }
        } catch (e) {
        }

        const debugEntry = {
            timestamp: new Date().toISOString(),
            source: source,
            teams: teams
        };

        existingData.push(debugEntry);
        
        if (existingData.length > 100) {
            existingData = existingData.slice(-100);
        }

        await fs.writeFile(debugFile, JSON.stringify(existingData, null, 2));
    } catch (error) {
        console.error(`Error saving debug teams for ${source}:`, error.message);
    }
}

async function fetchPolymarketOdds() {
    try {
        const sports = await getSportsLeagues();
        
        const soccerLeagues = sports.filter(s => {
            const sport = (s.sport || '').toLowerCase();
            return sport.includes('socc') || 
                   sport.includes('epl') ||
                   sport.includes('lal') ||
                   sport.includes('sea') ||
                   sport.includes('serie a') ||
                   sport.includes('bun') ||
                   sport.includes('fl1') ||
                   sport.includes('ligue 1') ||
                   sport.includes('ucl') ||
                   sport.includes('uel') ||
                   sport.includes('mls') ||
                   sport.includes('mex') ||
                   sport.includes('ere') ||
                   sport.includes('primeira') ||
                   sport.includes('super lig') ||
                   sport.includes('den') ||
                   sport.includes('superlig') ||
                   sport.includes('a league') ||
                   sport.includes('a-league') ||
                   sport.includes('libertadores') ||
                   sport.includes('copa del rey') ||
                   sport.includes('dfb') ||
                   sport.includes('pokal') ||
                   sport.includes('coupe de france') ||
                   sport.includes('superliga') ||
                   sport.includes('spl') ||
                   sport.includes('africa cup') ||
                   sport.includes('afcon');
        });

        const today = getTodayDateString();
        const tomorrow = getTomorrowDateString();

        const leaguePromises = soccerLeagues
            .filter(league => league.series)
            .map(async (league) => {
                try {
                    const events = await getLiveEvents(league.series);
                    if (Array.isArray(events)) {
                        const matches = events
                            .filter(isMatchEvent)
                            .filter(e => {
                                const matchDate = extractDateFromSlug(e.slug || '');
                                return matchDate && (matchDate.getTime() === today.getTime() || matchDate.getTime() === tomorrow.getTime());
                            })
                            .map(parsePolymarketMatch)
                            .filter(m => m !== null);
                        return matches;
                    }
                    return [];
                } catch (e) {
                    return [];
                }
            });

        const results = await Promise.all(leaguePromises);
        const allMatches = results.flat();

        // Update polymarket store
        polymarketOddsStore.clear();
        for (const match of allMatches) {
            polymarketOddsStore.set(match.eventId, match);
        }

        // Debug: Save Polymarket teams
        const polymarketTeams = allMatches.map(match => ({
            eventId: match.eventId,
            title: match.title,
            team1: match.team1.name,
            team1MarketId: match.team1.marketId,
            team2: match.team2.name,
            team2MarketId: match.team2.marketId,
            draw: match.draw ? match.draw.name : null,
            drawMarketId: match.draw ? match.draw.marketId : null,
            team1Odds: match.team1.odds,
            team2Odds: match.team2.odds,
            drawOdds: match.draw ? match.draw.odds : null
        }));
        await saveDebugTeams(polymarketTeams, 'polymarket');

        console.log(`📊 Polymarket: ${allMatches.length} matches loaded`);
        return allMatches;
    } catch (error) {
        console.error('Error fetching Polymarket odds:', error.message);
        return [];
    }
}

function findMatchingPolymarketEvent(stakeMatch) {
    const stakeMatchName = stakeMatch.match || '';
    const stakeTeams = stakeMatchName.split(' vs ').map(t => t.trim());
    
    if (stakeTeams.length < 2) return null;

    const polymatches = Array.from(polymarketOddsStore.values());
    
    const searchableMatches = polymatches.map(pm => ({
        searchName: `${pm.team1.name} ${pm.team2.name}`,
        team1Name: pm.team1.name,
        team2Name: pm.team2.name,
        original: pm
    }));

    // Try to match both teams
    for (const polyMatch of searchableMatches) {
        const team1Match = matchTeamName(stakeTeams[0], [{ name: polyMatch.team1Name }, { name: polyMatch.team2Name }]);
        const team2Match = matchTeamName(stakeTeams[1], [{ name: polyMatch.team1Name }, { name: polyMatch.team2Name }]);
        
        if (team1Match && team2Match && team1Match.name !== team2Match.name) {
            return polyMatch.original;
        }
    }


    const fuse = new Fuse(searchableMatches, {
        ...fuseOptions,
        keys: ['searchName'],
        threshold: 0.5
    });
    
    const results = fuse.search(stakeMatchName);
    if (results.length > 0 && results[0].score < 0.5) {
        return results[0].item.original;
    }

    return null;
}

function matchOutcomeToPolymarket(stakeOutcome, polymarketMatch) {
    const outcomeName = stakeOutcome.name || '';
    

    if (isDraw(outcomeName)) {
        return polymarketMatch.draw;
    }
    
  
    const teams = [
        { name: polymarketMatch.team1.name, data: polymarketMatch.team1 },
        { name: polymarketMatch.team2.name, data: polymarketMatch.team2 }
    ];
    
    const matched = matchTeamName(outcomeName, teams);
    if (matched) {
        return matched.name === polymarketMatch.team1.name 
            ? polymarketMatch.team1 
            : polymarketMatch.team2;
    }
    
    return null;
}

async function saveMatchedOdds(matchedData) {
    try {
        let existingData = [];
        try {
            const content = await fs.readFile(MATCHED_ODDS_FILE, 'utf-8');
            existingData = JSON.parse(content);
        } catch (e) {}

        const index = existingData.findIndex(d => d.match === matchedData.match);
        if (index >= 0) {
            existingData[index] = matchedData;
        } else {
            existingData.push(matchedData);
        }

        await fs.writeFile(MATCHED_ODDS_FILE, JSON.stringify(existingData, null, 2));
    } catch (error) {
        console.error('Error saving matched odds:', error.message);
    }
}

async function saveOpportunity(opportunity, betManager = null) {
    try {
        let existingData = [];
        try {
            const content = await fs.readFile(OPPORTUNITIES_FILE, 'utf-8');
            existingData = JSON.parse(content);
        } catch (e) {}

        existingData.push(opportunity);
        await fs.writeFile(OPPORTUNITIES_FILE, JSON.stringify(existingData, null, 2));
        console.log(`🚨 OPPORTUNITY FOUND: ${opportunity.match} - ${opportunity.selection}`);
        console.log(`   Stake: ${opportunity.stakeOdds} | Polymarket: ${opportunity.polymarketOdds} | Diff: ${opportunity.difference} (+${opportunity.percentageDiff}%)`);
        
        if (AUTO_BET_ENABLED && betManager && opportunity.difference >= MIN_ODDS_DIFFERENCE) {
            await betManager.placeBetsOnBothPlatforms(opportunity);
        } else if (AUTO_BET_ENABLED && opportunity.difference < MIN_ODDS_DIFFERENCE) {
            console.log(`   ⚠️  Difference too small (${opportunity.difference} < ${MIN_ODDS_DIFFERENCE}), skipping bet`);
        }
    } catch (error) {
        console.error('Error saving opportunity:', error.message);
    }
}

function processStakeOddsUpdate(stakeUpdate, betManager = null) {
    // PARA DEBUG 
    const stakeTeams = {
        match: stakeUpdate.match,
        fixtureId: stakeUpdate.fixtureId,
        tournament: stakeUpdate.tournament,
        country: stakeUpdate.country,
        outcomes: stakeUpdate.outcomes.map(o => ({
            name: o.name,
            odds: o.odds,
            active: o.active
        }))
    };
    saveDebugTeams([stakeTeams], 'stake').catch(err => {
       
    });

    const polymarketMatch = findMatchingPolymarketEvent(stakeUpdate);
    
    if (!polymarketMatch) {
        return null;
    }

    const matchedOdds = {
        match: stakeUpdate.match,
        timestamp: new Date().toISOString(),
        stakeFixtureId: stakeUpdate.fixtureId,
        polymarketEventId: polymarketMatch.eventId,
        selections: []
    };

    for (const outcome of stakeUpdate.outcomes) {
        const polyOutcome = matchOutcomeToPolymarket(outcome, polymarketMatch);
        
        if (polyOutcome) {
            const selection = {
                name: outcome.name,
                stakeOdds: outcome.odds,
                polymarketOdds: polyOutcome.odds,
                stakeSelectionId: outcome.id,
                polymarketSelectionId: polyOutcome.marketId,
                active: outcome.active
            };
            
            matchedOdds.selections.push(selection);

            //aRbitraje
            if (outcome.odds > polyOutcome.odds && outcome.active) {
                const opportunity = {
                    timestamp: new Date().toISOString(),
                    match: stakeUpdate.match,
                    selection: outcome.name,
                    stakeOdds: outcome.odds,
                    polymarketOdds: polyOutcome.odds,
                    difference: parseFloat((outcome.odds - polyOutcome.odds).toFixed(2)),
                    percentageDiff: parseFloat(((outcome.odds / polyOutcome.odds - 1) * 100).toFixed(2)),
                    stakeSelectionId: outcome.id,
                    polymarketSelectionId: polyOutcome.marketId,
                    stakeFixtureId: stakeUpdate.fixtureId,
                    polymarketEventId: polymarketMatch.eventId
                };
                
                saveOpportunity(opportunity, betManager);
            }
        }
    }

    if (matchedOdds.selections.length > 0) {
        saveMatchedOdds(matchedOdds);
        console.log(`✅ Matched: ${stakeUpdate.match} (${matchedOdds.selections.length} selections)`);
    }

    return matchedOdds;
}

async function main() {
    console.log('🚀 Starting Odds Matcher...\n');

    // equipos matcheados y oportunidades 
    await fs.writeFile(MATCHED_ODDS_FILE, '[]');
    await fs.writeFile(OPPORTUNITIES_FILE, '[]');

    // llamada  a poly 
    await fetchPolymarketOdds();

    // Polling a poly
    const polymarketInterval = setInterval(async () => {
        await fetchPolymarketOdds();
    }, POLYMARKET_POLL_INTERVAL);

    // enganche a socket de stake 
    const stakeConsumer = new OptimizedStakeWebSocketConsumer();
    
    try {
        await stakeConsumer.init();
        stakeConsumer.startCleanup();

        // iniciar comparador / matcher 
        const betManager = new BetManager(stakeConsumer);
        betManager.setBetAmount(BET_AMOUNT);
        
        // Inicializar Stake browser AHORA para que esté listo
        if (AUTO_BET_ENABLED) {
            console.log('[System] 🚀 Inicializando navegador de Stake...');
            await betManager.initializeStakeBetting();
            console.log('[System] ✅ Navegador de Stake listo para apuestas');
        }

        // Debug de monitoreo
        const monitoring = stakeConsumer.startRealtimeMonitoring((update) => {
            if (update.type === 'odds') {
                processStakeOddsUpdate(update, betManager);
            }
        });

        console.log('\n✅ Odds Matcher running!');
        console.log('📡 Stake: Real-time WebSocket updates');
        console.log(`📊 Polymarket: Polling every ${POLYMARKET_POLL_INTERVAL / 1000}s`);
        console.log('📁 Matched odds saved to: matched_odds.json');
        console.log('🚨 Opportunities saved to: opportunities.json');
        console.log(`💰 Auto-betting: ${AUTO_BET_ENABLED ? 'ENABLED' : 'DISABLED'}`);
        if (AUTO_BET_ENABLED) {
            console.log(`   Bet amount: $${BET_AMOUNT}`);
            console.log(`   Min odds difference: ${MIN_ODDS_DIFFERENCE}`);
            console.log('💾 Bet records saved to: placed_bets.json');
        }
        console.log();

        // Apagado
        process.on('SIGINT', async () => {
            console.log('\n🛑 Shutting down...');
            clearInterval(polymarketInterval);
            monitoring.stop();
            await betManager.cleanup();
            await stakeConsumer.close();
            process.exit(0);
        });

    } catch (error) {
        console.error('Error starting odds matcher:', error);
        clearInterval(polymarketInterval);
        if (betManager) {
            await betManager.cleanup();
        }
        await stakeConsumer.close();
        process.exit(1);
    }
}

main();

import { chromium } from 'playwright'; 
import fs from 'fs/promises';
import path from 'path';

async function saveToJson(data, filePath) {
    try {
        let existingData = [];
        try {
            const fileContent = await fs.readFile(filePath, 'utf-8');
            existingData = JSON.parse(fileContent);
            if (!Array.isArray(existingData)) {
                existingData = [];
            }
        } catch (error) {
        }

        existingData.push(data);
        await fs.writeFile(filePath, JSON.stringify(existingData, null, 2), 'utf-8');
    } catch (error) {
        console.error(error);
    }
}

class OptimizedStakeWebSocketConsumer {
    constructor() {
        this.browser = null;
        this.page = null;
        this.wsConnection = null;
        this.isConnected = false;
        this.oddsCallbacks = [];
        this.fixtureCallbacks = [];
        this.lastMessageTime = Date.now();
        this.jsonFilePath = path.join(process.cwd(), 'websocket_data.json');
        this.fixtureMap = new Map();
        this.activeIntervals = new Set();
        this.isClosed = false;
    }

    updateFixtureMap(fixtureData) {
        if (fixtureData?.id && fixtureData?.name) {
            const teams = fixtureData.data?.teams || [];
            const homeTeam = teams.find(team => team.qualifier === 'home')?.name || 'Unknown';
            const awayTeam = teams.find(team => team.qualifier === 'away')?.name || 'Unknown';
            this.fixtureMap.set(fixtureData.id, {
                name: `${homeTeam} vs ${awayTeam}`,
                teams: teams,
                status: fixtureData.eventStatus || { matchStatus: 'N/A', clock: { matchTime: 'N/A' }, homeScore: 0, awayScore: 0 },
                tournament: fixtureData.tournament?.name || 'Unknown',
                country: fixtureData.tournament?.category?.name || 'Unknown',
                startTime: fixtureData.data?.startTime || null
            });
        }
    }

    async init() {
        try {
            this.isClosed = false;
            
            this.browser = await chromium.launch({
                headless: false,
                channel: 'chrome',
                args: [
                    '--disable-blink-features=AutomationControlled',
                    '--disable-dev-shm-usage',
                    '--disable-web-security',
                    '--disable-features=VizDisplayCompositor',
                    '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36'
                ]
            });

            const context = await this.browser.newContext({
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
                viewport: { width: 1920, height: 1080 },
                locale: 'en-US',
                timezoneId: 'America/Mexico_City'
            });

            this.page = await context.newPage();
            
            // Agregar cookie de locale en inglés para que Stake muestre los nombres en inglés
            await this.page.context().addCookies([
                { 
                    name: 'locale', 
                    value: 'en', 
                    domain: '.stake.com', 
                    path: '/' 
                }
            ]);

            await this.page.addInitScript(() => {
                const originalWebSocket = window.WebSocket;
                window.oddsUpdates = [];
                window.fixtureUpdates = [];
                window.lastOddsUpdate = Date.now();
                
                window.WebSocket = function(url, protocols) {
                    console.log('WebSocket en:', url);
                    const ws = new originalWebSocket(url, protocols);
                    
                    ws.addEventListener('message', (event) => {
                        try {
                            const parsed = JSON.parse(event.data);
                            
                            if (parsed.type === 'next' && parsed.payload?.data) {
                                const data = parsed.payload.data;
                                
                                if (data.sportMarket) {
                                    window.oddsUpdates.push({
                                        timestamp: Date.now(),
                                        market: data.sportMarket,
                                        processed: false
                                    });
                                    window.lastOddsUpdate = Date.now();
                                }
                                
                                if (data.sportFixture) {
                                    window.fixtureUpdates.push({
                                        timestamp: Date.now(),
                                        fixture: data.sportFixture,
                                        processed: false
                                    });
                                }
                            }
                        } catch (e) {
                        }
                    });
                    
                    return ws;
                };
                
                Object.setPrototypeOf(window.WebSocket, originalWebSocket);
                Object.defineProperty(window.WebSocket, 'prototype', {
                    value: originalWebSocket.prototype,
                    writable: false
                });
            });

            await this.page.addInitScript(() => {
                Object.defineProperty(navigator, 'webdriver', {
                    get: () => undefined,
                });
                delete window.chrome?.runtime?.onConnect;
            });


            await this.page.goto('https://stake.com/sports', { 
                waitUntil: 'networkidle',
                timeout: 30000 
            });

            await this.page.waitForTimeout(3000);

            try {
                // Intentar click en "Live" (inglés) primero, si no funciona intentar "En vivo" (español) como fallback
                try {
                    await this.page.click('text=Live', { timeout: 3000 });
                } catch (e) {
                    // Fallback a español por si acaso
                    await this.page.click('text=En vivo', { timeout: 3000 });
                }
                await this.page.waitForTimeout(2000);
                
                await this.page.evaluate(() => {
                    window.scrollTo(0, 1000);
                });
                await this.page.waitForTimeout(2000);
                
                const matches = await this.page.$$('[data-testid*="fixture"], .fixture, [class*="match"]');
                if (matches.length > 0) {
                    for (let i = 0; i < Math.min(3, matches.length); i++) {
                        try {
                            await matches[i].click({ timeout: 1000 });
                            await this.page.waitForTimeout(1000);
                        } catch (e) {
                        }
                    }
                }
            } catch (e) {
                console.log('Error activating subscriptions:', e.message);
            }

            await this.page.waitForTimeout(3000);
            console.log('✅ WebSocket consumer initialized and subscriptions activated');
            this.isConnected = true;

        } catch (error) {
            console.error('Error during WebSocket initialization:', error);
            throw error;
        }
    }

    async isPageAvailable() {
        if (this.isClosed || !this.page) return false;
        
        try {
            await this.page.evaluate(() => true);
            return true;
        } catch (error) {
            return false;
        }
    }

    startOddsMonitoring(callback, options = {}) {
        const { interval = 100 } = options;
        
        const monitoringInterval = setInterval(async () => {
            if (!await this.isPageAvailable()) {
                console.log('Cloudfare');
                return;
            }

            try {
                const oddsUpdates = await this.page.evaluate(() => {
                    const updates = window.oddsUpdates.filter(update => !update.processed);
                    updates.forEach(update => update.processed = true);
                    return updates;
                });

                for (const update of oddsUpdates) {
                    await saveToJson({
                        type: 'odds',
                        timestamp: update.timestamp,
                        data: update.market
                    }, this.jsonFilePath);

                    callback({
                        type: 'odds',
                        timestamp: update.timestamp,
                        data: update.market
                    });
                }

            } catch (error) {
                if (!this.isClosed) {
                    console.error('Error monitoring odds:', error.message);
                }
            }
        }, interval);

        this.activeIntervals.add(monitoringInterval);
        return monitoringInterval;
    }

    //para traer datos del fixture (nombre de partido,marcador,etc. (no tengo odds aca))
    startFixtureMonitoring(callback, options = {}) {
        const { interval = 10000 } = options; 
        
        const monitoringInterval = setInterval(async () => {
            if (!await this.isPageAvailable()) {
                console.log('Page not available, skipping fixture monitoring');
                return;
            }

            try {
                const fixtureUpdates = await this.page.evaluate(() => {
                    const updates = window.fixtureUpdates.filter(update => !update.processed);
                    updates.forEach(update => update.processed = true);
                    return updates;
                });

                for (const update of fixtureUpdates) {
                    this.updateFixtureMap(update.fixture);

                    await saveToJson({
                        type: 'fixture',
                        timestamp: update.timestamp,
                        data: update.fixture
                    }, this.jsonFilePath);

                    callback({
                        type: 'fixture',
                        timestamp: update.timestamp,
                        data: update.fixture
                    });
                }

            } catch (error) {
                if (!this.isClosed) {
                    console.error('Error monitoring fixtures:', error.message);
                }
            }
        }, interval);

        this.activeIntervals.add(monitoringInterval);
        return monitoringInterval;
    }

    //monitorear odds del socket
    startRealtimeMonitoring(callback, options = {}) {
        const oddsInterval = this.startOddsMonitoring((update) => {
            if (update.type === 'odds') {
                const outcomes = update.data.outcomes || [];
                
                if (update.data.name !== '1x2') {
                    return;  
                }

                const fixtureId = update.data?.fixture?.id;
                const fixture = this.fixtureMap.get(fixtureId) || { 
                    name: 'Partido desconocido', 
                    teams: [], 
                    tournament: 'Unknown',
                    country: 'Unknown',
                    status: { matchStatus: 'N/A', clock: { matchTime: 'N/A' }, homeScore: 0, awayScore: 0 },
                    startTime: null
                };
                
                const homeTeamOutcome = outcomes.find(o => 
                    !o.name.toLowerCase().includes('empate') && 
                    !o.name.toLowerCase().includes('draw') && 
                    !o.name.toLowerCase().includes('tie') && 
                    !o.name.toLowerCase().includes('x')
                );
                
                const awayTeamOutcome = outcomes.find(o => 
                    !o.name.toLowerCase().includes('empate') && 
                    !o.name.toLowerCase().includes('draw') && 
                    !o.name.toLowerCase().includes('tie') && 
                    !o.name.toLowerCase().includes('x') && 
                    o.name !== homeTeamOutcome?.name
                );

                const matchName = fixture.name || (homeTeamOutcome && awayTeamOutcome ? `${homeTeamOutcome.name} vs ${awayTeamOutcome.name}` : 'Unknown Match');

                const formattedOdds = outcomes.map(outcome => ({
                    name: outcome.name || 'Resultado desconocido',
                    odds: outcome.odds,
                    active: outcome.active !== false,
                    id: outcome.id
                }));

                const readableUpdate = {
                    type: 'odds',
                    match: matchName,
                    tournament: fixture.tournament,
                    country: fixture.country,
                    matchStatus: fixture.status?.matchStatus || 'N/A',
                    matchTime: fixture.status?.clock?.matchTime || 'N/A',
                    homeScore: fixture.status?.homeScore || 0,
                    awayScore: fixture.status?.awayScore || 0,
                    market: update.data.name || 'Mercado desconocido',
                    outcomes: formattedOdds,
                    timestamp: new Date(update.timestamp).toLocaleString(),
                    fixtureId: fixtureId,
                    startTime: fixture.startTime
                };
                
                callback(readableUpdate);
            }
        }, { interval: options.oddsInterval || 100 });

        const fixtureInterval = this.startFixtureMonitoring((update) => {
            
        }, { interval: options.fixtureInterval || 10000 }); //solo cada 10 s pro que el fixture no es necesario tan seguido

        return {
            oddsInterval,
            fixtureInterval,
            stop: () => {
                clearInterval(oddsInterval);
                clearInterval(fixtureInterval);
                this.activeIntervals.delete(oddsInterval);
                this.activeIntervals.delete(fixtureInterval);
            }
        };
    }

   
//para limpiar procesos cuabdo cierre
    startCleanup() {
        const cleanupInterval = setInterval(async () => {
            if (!await this.isPageAvailable()) {
                return;
            }

            try {
                await this.page.evaluate(() => {
                    const now = Date.now();
                    if (window.oddsUpdates) {
                        window.oddsUpdates = window.oddsUpdates.filter(
                            update => now - update.timestamp < 60000
                        );
                    }
                    if (window.fixtureUpdates) {
                        window.fixtureUpdates = window.fixtureUpdates.filter(
                            update => now - update.timestamp < 60000
                        );
                    }
                });
            } catch (error) {
                if (!this.isClosed) {
                    console.error('cloudfare', error.message);
                }
            }
        }, 30000);

        this.activeIntervals.add(cleanupInterval);
        return cleanupInterval;
    }

    async close() {
        this.isClosed = true;
        
        for (const interval of this.activeIntervals) {
            clearInterval(interval);
        }
        this.activeIntervals.clear();

        if (this.browser) {
            try {
                await Promise.race([
                    this.browser.close(),
                    new Promise(resolve => setTimeout(resolve, 5000))
                ]);
                console.log('socket cerrado');
            } catch (error) {
                console.error('error cerrando el la pagina', error.message);
            }
        }
    }
}

export default OptimizedStakeWebSocketConsumer;